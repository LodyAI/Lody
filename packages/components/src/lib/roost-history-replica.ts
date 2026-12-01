import {
  Cause,
  Duration,
  Effect,
  Exit,
  Fiber,
  ManagedRuntime,
  Scope,
  Stream as EffectStream,
} from 'effect';
import {
  DurableFailure,
  StreamsAuth,
  makeDurableStream,
  streamsAuthLegacy,
  type ExplicitDurableAdapter,
  type ExplicitDurableApplyContext,
  type ExplicitDurableCursor,
  type ExplicitDurableHealth,
  type ExplicitDurablePersistence,
  type ExplicitDurableStream,
  type ExplicitDurableSubscription,
  type StreamsWebSocketOptions,
  type TransportError,
} from '@loro-dev/streams-crdt/effect';
import { Identity, IndexedDbStorage, Store, StoreError, type Stream } from '@loro-dev/roost';
import {
  LodyHistory,
  fromApplicationJson,
  isPrimarySegmentId,
  toApplicationJson,
  type VisibleMessageEntry,
  type VisiblePrimaryPage,
} from '@loro-dev/roost/lody-history';
import {
  ExplicitSync,
  logicalWorkScope,
  type BatchReceiptEntry,
  type WorkScope,
} from '@loro-dev/roost/sync';
import {
  LORO_STREAMS_BUCKET_ID,
  ROOST_STREAM_MAX_BATCH_PLAINTEXT_BYTES,
  SESSION_HISTORY_READ_MAX_PAGE,
  RoostCloudHistoryPendingError,
  RoostCloudHistoryRequestError,
  RoostCloudHistoryTransportError,
  createLoroStreamUrl,
  createLoroStreamsWebSocketAuth,
  getLoroSessionHistoryStreamId,
  getLoroStreamsShardUrls,
  loroStreamsWebSocketOptions,
  type PermissionOutcome,
  type RoostCloudSyncState,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import {
  applyRoostPermissionResponses,
  collectPendingPermissionRequestIds,
  createRoostDirectoryRow,
  normalizeRoostSessionEntry,
  parseRoostPermissionResponse,
  projectRoostEntry,
  readSessionHistoryMetadata,
  selectTurnOutput,
  type RoostPermissionResponseRecord,
  type SessionDataChangeListener,
  type SessionDirectoryRow,
  type SessionEntry,
  type SessionHistoryDirectoryPage,
  type SessionHistoryReader,
  type SessionInputAcceptanceResult,
  type SessionTurn,
  type SessionTurnRead,
} from '@lody/shared/session-data';

export const ROOST_HISTORY_REPLICA_DB_PREFIX = 'lody-roost-replica-v2:';
export const ROOST_DEVICE_IDENTITY_STORAGE_KEY = 'lody:roost-device-identity-v1';

const EXPLICIT_CURSOR_TABLE = 'lody_streams_explicit_cursor_v1';
const BACKWARD_STATE_TABLE = 'lody_roost_replica_backward_v1';
const PAGE_SIZE = 40;
const BACKWARD_PAGE_BYTES = 256 * 1024;
const MAX_TAIL_JOIN_PAGES = 32;
const MAX_PREFIX_BACKFILL_PAGES = 8;
const LEADER_RPC_TIMEOUT_MS = 15_000;
const INITIAL_WAIT_TIMEOUT_MS = 15_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const HEX_32 = /^[0-9a-f]{32}$/;
const HEX_64 = /^[0-9a-f]{64}$/;

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');

const unhex = (value: string): Uint8Array =>
  Uint8Array.from(value.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));

const clone = <T>(value: T): T => structuredClone(value);

const toStorageJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

const equal = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (typeof left === 'bigint' || typeof right === 'bigint') return left === right;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => equal(item, right[index]));
  }
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
    return false;
  }
  const l = left as Record<string, unknown>;
  const r = right as Record<string, unknown>;
  const keys = new Set([...Object.keys(l), ...Object.keys(r)]);
  return [...keys].every((key) => equal(l[key], r[key]));
};

export function roostReplicaDbName(
  accountId: string | null | undefined,
  workspaceId: WorkspaceId
): string {
  return `${ROOST_HISTORY_REPLICA_DB_PREFIX}${accountId?.trim() || 'local'}:${workspaceId}`;
}

/** Shared persistent Ed25519 signing identity for this browser/Electron profile. */
let cachedDeviceIdentity: Identity | undefined;

export function getOrCreateRoostDeviceIdentity(overrideSeed?: Uint8Array): Identity {
  if (overrideSeed) return Identity.fromSeed(overrideSeed);
  if (cachedDeviceIdentity) return cachedDeviceIdentity;
  try {
    const stored = globalThis.localStorage?.getItem(ROOST_DEVICE_IDENTITY_STORAGE_KEY);
    if (stored && HEX_64.test(stored)) {
      cachedDeviceIdentity = Identity.fromSeed(unhex(stored));
      return cachedDeviceIdentity;
    }
  } catch {}
  const seed = globalThis.crypto.getRandomValues(new Uint8Array(32));
  try {
    globalThis.localStorage?.setItem(ROOST_DEVICE_IDENTITY_STORAGE_KEY, hex(seed));
  } catch {}
  cachedDeviceIdentity = Identity.fromSeed(seed);
  return cachedDeviceIdentity;
}

/** Test-only helper to clear the cached in-memory device identity singleton. */
export function resetRoostDeviceIdentityCacheForTests(): void {
  cachedDeviceIdentity = undefined;
}

async function computeRemoteId(bucketId: string, physicalStreamId: string): Promise<Uint8Array> {
  const input = encoder.encode(`lody-streams-explicit-v1\0${bucketId}\0${physicalStreamId}`);
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const digest = await subtle.digest('SHA-256', input);
    return new Uint8Array(digest, 0, 16);
  }
  // Deterministic 16-byte FNV-1a fallback when WebCrypto subtle is absent.
  const out = new Uint8Array(16);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    h1 = Math.imul(h1 ^ input[i]!, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ input[input.length - 1 - i]!, 0x01000193) >>> 0;
  }
  const view = new DataView(out.buffer);
  view.setUint32(0, h1);
  view.setUint32(4, h2);
  view.setUint32(8, (h1 ^ 0x9e3779b9) >>> 0);
  view.setUint32(12, (h2 ^ 0x85ebca6b) >>> 0);
  return out;
}

type Database = {
  readonly storage: IndexedDbStorage;
  readonly store: Store;
  readonly explicitSync: ExplicitSync;
};
type DatabaseLease = Database & { release(): Promise<void> };
const databases = new Map<string, { refs: number; ready: Promise<Database> }>();
const closingDatabases = new Map<string, Promise<void>>();

async function acquireDatabase(name: string): Promise<DatabaseLease> {
  let entry = databases.get(name);
  if (!entry) {
    const pendingClose = closingDatabases.get(name);
    entry = {
      refs: 0,
      ready: (async () => {
        await pendingClose;
        const storage = await IndexedDbStorage.open(name);
        const store = new Store(storage, () => true, {
          clock: () => BigInt(Date.now()),
          randomBytes: () => globalThis.crypto.getRandomValues(new Uint8Array(16)),
        });
        const explicitSync = new ExplicitSync(storage);
        return { storage, store, explicitSync };
      })(),
    };
    databases.set(name, entry);
  }
  const acquired = entry;
  acquired.refs += 1;
  let database: Database;
  try {
    database = await acquired.ready;
  } catch (error) {
    acquired.refs -= 1;
    if (databases.get(name) === acquired) databases.delete(name);
    throw error;
  }
  let released = false;
  return {
    ...database,
    async release() {
      if (released) return;
      released = true;
      if (--acquired.refs > 0) return;
      if (databases.get(name) === acquired) databases.delete(name);
      const closing = (async () => {
        await database.store.close();
        await database.storage.close();
      })();
      closingDatabases.set(name, closing);
      try {
        await closing;
      } finally {
        if (closingDatabases.get(name) === closing) closingDatabases.delete(name);
      }
    },
  };
}

type BackwardReplicaState = {
  readonly version: 1;
  readonly streamUrl: string;
  readonly initialized: boolean;
  readonly reachedStart: boolean;
  readonly beforeOffset?: string;
};

async function readIndexJson<T>(
  stream: Stream,
  table: string,
  key: Uint8Array
): Promise<T | undefined> {
  const rows = await stream.scanIndex(table, key, 1);
  const first = rows[0];
  if (!first || hex(first.key) !== hex(key)) return undefined;
  try {
    return JSON.parse(decoder.decode(first.value)) as T;
  } catch {
    return undefined;
  }
}

async function writeIndexJson(
  stream: Stream,
  table: string,
  key: Uint8Array,
  value: unknown
): Promise<void> {
  const encoded = encoder.encode(JSON.stringify(value));
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const rows = await stream.scanIndex(table, key, 1);
    const existing = rows[0] && hex(rows[0].key) === hex(key) ? rows[0].value : null;
    const committed = await stream.compareAndWriteIndex(
      [{ table, key, value: existing }],
      [{ table, key, value: encoded }]
    );
    if (committed) return;
  }
  throw new Error(`Failed to persist Roost replica index state (${table})`);
}

function decodeStoredCursor(
  value: unknown,
  expectedStreamUrl: string
): ExplicitDurableCursor | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Partial<ExplicitDurableCursor & { version?: number }>;
  if (
    row.version !== 1 ||
    row.streamUrl !== expectedStreamUrl ||
    typeof row.nextOffset !== 'string' ||
    !row.nextOffset.length ||
    typeof row.updatedAtMs !== 'number' ||
    !Number.isFinite(row.updatedAtMs)
  ) {
    return null;
  }
  return {
    streamUrl: row.streamUrl,
    nextOffset: row.nextOffset,
    updatedAtMs: row.updatedAtMs,
  };
}

function decodeBackwardState(value: unknown, expectedStreamUrl: string): BackwardReplicaState {
  if (!value || typeof value !== 'object') {
    return {
      version: 1,
      streamUrl: expectedStreamUrl,
      initialized: false,
      reachedStart: false,
    };
  }
  const row = value as Partial<BackwardReplicaState>;
  if (
    row.version !== 1 ||
    row.streamUrl !== expectedStreamUrl ||
    typeof row.initialized !== 'boolean' ||
    typeof row.reachedStart !== 'boolean'
  ) {
    return {
      version: 1,
      streamUrl: expectedStreamUrl,
      initialized: false,
      reachedStart: false,
    };
  }
  return {
    version: 1,
    streamUrl: expectedStreamUrl,
    initialized: row.initialized,
    reachedStart: row.reachedStart,
    ...(typeof row.beforeOffset === 'string' && row.beforeOffset.length
      ? { beforeOffset: row.beforeOffset }
      : {}),
  };
}

type SyncChannelMessage =
  | { readonly kind: 'leader-announced'; readonly fromTabId: string }
  | { readonly kind: 'local-write'; readonly fromTabId: string; readonly turnId?: string }
  | { readonly kind: 'remote-applied'; readonly fromTabId: string }
  | { readonly kind: 'request-refresh'; readonly fromTabId: string }
  | {
      readonly kind: 'request-older';
      readonly fromTabId: string;
      readonly requestId: string;
      readonly targetTurnCount?: number;
    }
  | {
      readonly kind: 'older-done';
      readonly fromTabId: string;
      readonly requestId: string;
      readonly ok: boolean;
      readonly error?: string;
      readonly httpStatus?: number;
      readonly refused?: boolean;
      readonly transportError?: boolean;
    }
  | { readonly kind: 'request-backfill'; readonly fromTabId: string; readonly requestId: string }
  | {
      readonly kind: 'backfill-done';
      readonly fromTabId: string;
      readonly requestId: string;
      readonly ok: boolean;
      readonly error?: string;
      readonly httpStatus?: number;
      readonly refused?: boolean;
      readonly transportError?: boolean;
    }
  | { readonly kind: 'request-upload-ack'; readonly fromTabId: string; readonly requestId: string }
  | {
      readonly kind: 'upload-acked';
      readonly fromTabId: string;
      readonly requestId: string;
      readonly acked: boolean;
    }
  | { readonly kind: 'request-sync-status'; readonly fromTabId: string; readonly requestId: string }
  | {
      readonly kind: 'sync-status';
      readonly fromTabId: string;
      readonly requestId?: string;
      readonly status: RoostCloudSyncState;
      readonly initialized: boolean;
    };

function getTransportErrorStatus(error: TransportError | undefined): number | undefined {
  if (!error) return undefined;
  if ('status' in error && typeof error.status === 'number') return error.status;
  const ctx = 'context' in error ? error.context : undefined;
  if (ctx && typeof ctx === 'object' && 'status' in ctx && typeof ctx.status === 'number') {
    return ctx.status;
  }
  return undefined;
}

const WRITE_BLOCKED_SERVER_CODES = new Set([
  'space_read_only',
  'space_quota_exceeded',
  'space_stream_limit_exceeded',
]);

function getTransportServerErrorCode(error: TransportError | undefined): string | undefined {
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

function isWriteBlockedTransportError(error: TransportError | undefined): boolean {
  if (!error) return false;
  if (getTransportErrorStatus(error) === 507) return true;
  const code = getTransportServerErrorCode(error);
  return code !== undefined && WRITE_BLOCKED_SERVER_CODES.has(code);
}

function isTerminalRefusalStatus(httpStatus: number | undefined): httpStatus is number {
  return httpStatus === 401 || httpStatus === 403 || httpStatus === 404 || httpStatus === 410;
}

function extractHttpStatus(error: unknown): number | undefined {
  if (error instanceof RoostCloudHistoryRequestError) return error.status;
  if (error instanceof DurableFailure) return getTransportErrorStatus(error.transport);
  if (error && typeof error === 'object' && 'status' in error && typeof error.status === 'number') {
    return error.status;
  }
  return undefined;
}

function normalizeReplicaFailure(error: unknown): Error {
  if (
    error instanceof RoostCloudHistoryRequestError ||
    error instanceof RoostCloudHistoryTransportError ||
    error instanceof RoostCloudHistoryPendingError
  ) {
    return error;
  }
  if (error instanceof DurableFailure && isWriteBlockedTransportError(error.transport)) {
    return new RoostCloudHistoryTransportError();
  }
  const st = extractHttpStatus(error);
  if (st !== undefined) return new RoostCloudHistoryRequestError(st);
  if (error instanceof DOMException && error.name === 'QuotaExceededError') return error;
  if (error instanceof Error && error.name === 'AbortError') return error;
  return new RoostCloudHistoryTransportError();
}

export function canReadRoostHistoryFromOwnerAfter(error: unknown): boolean {
  const status = extractHttpStatus(error);
  if (status !== undefined) return !isTerminalRefusalStatus(status);
  return (
    error instanceof DurableFailure ||
    error instanceof RoostCloudHistoryPendingError ||
    error instanceof RoostCloudHistoryTransportError ||
    (error instanceof DOMException && error.name === 'QuotaExceededError') ||
    (error instanceof Error && error.name === 'TimeoutError')
  );
}

export type RoostStreamsTransportAccess = {
  readonly token: string;
  readonly gatewayBaseUrl: string;
  readonly shardHostSuffix?: string;
};

export type RoostHistoryReplicaOptions = {
  readonly accountId?: string | null;
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
  readonly bucketId?: string;
  readonly resolveStreamsTransport: (options?: {
    readonly forceRefresh?: boolean;
    readonly signal?: AbortSignal;
  }) => Promise<RoostStreamsTransportAccess>;
  readonly webSocketEnabled?: boolean;
  readonly wsAuthPoolKey?: string;
  readonly webSocket?: StreamsWebSocketOptions;
  readonly fetch?: typeof fetch;
  readonly dbName?: string;
  readonly deviceSeed?: Uint8Array;
  readonly disableWebLocks?: boolean;
  readonly onSyncState?: (state: { checkpoint: string } | { reason: string }) => void;
};

export type RoostAcceptedUserTurn = {
  readonly turnId: string;
  readonly active: boolean;
  readonly waitForUploadAck: (timeoutMs?: number, signal?: AbortSignal) => Promise<boolean>;
};

export type RoostHistoryReplica = {
  readonly history: SessionHistoryReader;
  watchPublication(listener: () => void): () => void;
  syncStatus(): RoostCloudSyncState;
  ownerReadAllowed(): boolean;
  watchSyncStatus(listener: () => void): () => void;
  prepareLatestWindow(): Promise<void>;
  readPublishedSnapshot(): Promise<SessionEntry[]>;
  acceptUserTurn(entry: SessionTurn): Promise<RoostAcceptedUserTurn>;
  lookupUserTurn(entry: SessionTurn): Promise<SessionInputAcceptanceResult>;
  respondPermission(
    requestId: string,
    outcome: PermissionOutcome,
    options?: { readonly turnId?: string }
  ): Promise<boolean>;
  purgeLocalReplica(): Promise<void>;
  refresh(): void;
  dispose(): void;
};

type OpenedLocalReplica = {
  readonly lease: DatabaseLease;
  readonly stream: Stream;
  readonly history: LodyHistory;
  readonly explicitSync: ExplicitSync;
  readonly scope: WorkScope;
  readonly remoteId: Uint8Array;
  readonly physicalStreamId: string;
};

type LeaderRuntime = {
  readonly streamUrl: string;
  readonly durableStream: ExplicitDurableStream;
  readonly subscription: ExplicitDurableSubscription;
  readonly scope: Scope.Closeable;
  readonly runtime: ManagedRuntime.ManagedRuntime<StreamsAuth, never>;
  readonly healthFiber: Fiber.Fiber<void, never>;
  readonly missingStreamProbeFiber?: Fiber.Fiber<void, never>;
  teardownPromise?: Promise<void>;
};

const createTabId = (): string => {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return hex(globalThis.crypto.getRandomValues(new Uint8Array(16)));
};

/**
 * Browser multi-writer Roost replica driven by Native Effect `makeDurableStream`
 * (`mode: 'explicit'`, `initialReadStrategy: 'tail-join'`, `allowMissingStream: true`).
 *
 * Multiple tabs share one per-workspace IndexedDB database and one device signing
 * identity. A long-lived Web Lock elects one leader per session to run the live
 * Streams subscription; followers read/write IndexedDB directly and coordinate
 * uploads, older-page reads, and backfill via `BroadcastChannel`.
 */
export function createRoostHistoryReplica(
  options: RoostHistoryReplicaOptions
): RoostHistoryReplica {
  const bucketId = options.bucketId ?? LORO_STREAMS_BUCKET_ID;
  const physicalStreamId = getLoroSessionHistoryStreamId(options.workspaceId, options.sessionId);
  const dbName = options.dbName ?? roostReplicaDbName(options.accountId, options.workspaceId);
  const lockName = `lody:roost-sync:${dbName}:${options.sessionId}`;
  const usesWebLocks =
    !options.disableWebLocks && typeof globalThis.navigator?.locks?.request === 'function';
  const tabId = createTabId();

  const abort = new AbortController();
  const listeners = new Set<SessionDataChangeListener>();
  const publicationListeners = new Set<() => void>();
  const statusListeners = new Set<() => void>();
  const localWriteWakes = new Set<() => void>();
  const leaderPromotedWakes = new Set<() => void>();
  const pendingChannelRequests = new Map<
    string,
    {
      readonly kind: SyncChannelMessage['kind'];
      readonly resolve: (message: SyncChannelMessage) => void;
      readonly reject: (error: unknown) => void;
      readonly resend: () => void;
    }
  >();

  let status: RoostCloudSyncState = { phase: 'idle' };
  let lastFailure: unknown;
  let refusedError: RoostCloudHistoryRequestError | undefined;
  let syncedLastErrorRef: TransportError | undefined;
  let openedPromise: Promise<OpenedLocalReplica> | undefined;
  let openedLocal: OpenedLocalReplica | undefined;
  let isLeader = false;
  let lastAttemptWasLeader = false;
  let leaderAttemptSeq = 0;
  let bootingLeader: LeaderRuntime | undefined;
  let leaderRuntime: LeaderRuntime | undefined;
  let activeLeaderRun: Promise<void> | undefined;
  let activeTeardown: Promise<void> = Promise.resolve();
  let leaderReadyPromise: Promise<void> | undefined;
  let leaderReadyResolve: (() => void) | undefined;
  let leaderReadyReject: ((error: unknown) => void) | undefined;
  let releaseLockResolve: (() => void) | undefined;
  let leaderStarted = false;
  let currentStreamUrl: string | undefined;
  let backwardOpSerial: Promise<unknown> = Promise.resolve();
  let prefixBackfillInFlight = false;
  let tailJoinPages = 0;

  let channel: BroadcastChannel | undefined;
  if (!options.disableWebLocks && typeof globalThis.BroadcastChannel === 'function') {
    try {
      channel = new BroadcastChannel(lockName);
    } catch {
      channel = undefined;
    }
  }

  const postChannel = (message: SyncChannelMessage): void => {
    try {
      channel?.postMessage(message);
    } catch {}
  };

  const report = (next: RoostCloudSyncState, failure?: unknown): void => {
    if (abort.signal.aborted) return;
    if (refusedError && next.phase !== 'refused') return;
    const ownerRecoveryChanged =
      canReadRoostHistoryFromOwnerAfter(lastFailure) !== canReadRoostHistoryFromOwnerAfter(failure);
    lastFailure = failure;
    if (
      !ownerRecoveryChanged &&
      status.phase === next.phase &&
      status.httpStatus === next.httpStatus &&
      status.newerVersionPending === next.newerVersionPending
    ) {
      return;
    }
    status = next;
    for (const listener of statusListeners) {
      try {
        listener();
      } catch {}
    }
  };

  const notifyLocalChange = (
    change: Parameters<SessionDataChangeListener>[0],
    notifyPublications = true
  ): void => {
    if (abort.signal.aborted) return;
    for (const listener of listeners) {
      try {
        listener(change);
      } catch (error) {
        console.error('Roost browser replica observer failed', error);
      }
    }
    if (notifyPublications) {
      for (const listener of publicationListeners) {
        try {
          listener();
        } catch {}
      }
    }
  };

  const assertOpen = (): void => {
    if (abort.signal.aborted) throw new Error('Roost history replica is disposed');
  };

  const assertNotRefused = (): void => {
    assertOpen();
    if (refusedError) throw refusedError;
  };

  const ensureLocal = (): Promise<OpenedLocalReplica> => {
    assertOpen();
    if (openedPromise) return openedPromise;
    openedPromise = (async () => {
      const [lease, remoteId] = await Promise.all([
        acquireDatabase(dbName),
        computeRemoteId(bucketId, physicalStreamId),
      ]);
      if (abort.signal.aborted) {
        await lease.release().catch(() => {});
        throw new Error('Roost history replica is disposed');
      }
      const stream = lease.store.stream(physicalStreamId);
      const identity = getOrCreateRoostDeviceIdentity(options.deviceSeed);
      const history = new LodyHistory(stream, identity);
      const scope = logicalWorkScope(remoteId, physicalStreamId);
      openedLocal = {
        lease,
        stream,
        history,
        explicitSync: lease.explicitSync,
        scope,
        remoteId,
        physicalStreamId,
      };
      return openedLocal;
    })().catch((error) => {
      openedPromise = undefined;
      throw error;
    });
    return openedPromise;
  };

  const readBackwardState = async (
    local: OpenedLocalReplica,
    streamUrl: string
  ): Promise<BackwardReplicaState> => {
    const raw = await readIndexJson<BackwardReplicaState>(
      local.stream,
      BACKWARD_STATE_TABLE,
      local.remoteId
    );
    return decodeBackwardState(raw, streamUrl);
  };

  const saveBackwardState = async (
    local: OpenedLocalReplica,
    next: BackwardReplicaState
  ): Promise<void> => {
    await writeIndexJson(local.stream, BACKWARD_STATE_TABLE, local.remoteId, next);
  };

  const readAnyBackwardState = async (
    local: OpenedLocalReplica
  ): Promise<BackwardReplicaState | undefined> => {
    const raw = await readIndexJson<BackwardReplicaState>(
      local.stream,
      BACKWARD_STATE_TABLE,
      local.remoteId
    );
    if (!raw || raw.version !== 1 || typeof raw.streamUrl !== 'string') return undefined;
    return decodeBackwardState(raw, raw.streamUrl);
  };

  const hasSameTurnSequenceGaps = async (local: OpenedLocalReplica): Promise<boolean> => {
    const pending = await local.stream.pendingTurns(undefined, 256);
    if (!pending.length) return false;
    const missing = await local.stream.missingDependencies(pending);
    return missing.some((dep) => dep.sequences.length > 0);
  };

  const projectVisibleEntries = async (
    local: OpenedLocalReplica,
    visible: readonly VisibleMessageEntry[]
  ): Promise<SessionEntry[]> => {
    const permissionCache = new Map<string, Promise<RoostPermissionResponseRecord[]>>();
    const loadResponses = (requestId: string): Promise<RoostPermissionResponseRecord[]> => {
      let pending = permissionCache.get(requestId);
      if (!pending) {
        pending = local.history.listPermissionResponses(requestId).then((messages) => {
          const parsed: RoostPermissionResponseRecord[] = [];
          for (const msg of messages) {
            const recordItem = parseRoostPermissionResponse(
              requestId,
              toApplicationJson(msg.content),
              msg.sealed
            );
            if (recordItem) parsed.push(recordItem);
          }
          return parsed;
        });
        permissionCache.set(requestId, pending);
      }
      return pending;
    };

    const entries: SessionEntry[] = [];
    for (const item of visible) {
      const primaryContent = toApplicationJson(item.primary.content);
      const stateContents = item.states.map((state) => toApplicationJson(state.content));
      let projected = projectRoostEntry(
        primaryContent,
        hex(item.primary.turnId),
        stateContents,
        undefined,
        { businessId: item.primary.businessId, strictState: false }
      );
      const pendingRequestIds = collectPendingPermissionRequestIds(projected);
      if (pendingRequestIds.length) {
        const responses = (
          await Promise.all(pendingRequestIds.map((id) => loadResponses(id)))
        ).flat();
        if (responses.length) {
          projected = applyRoostPermissionResponses(projected, responses);
        }
      }
      entries.push(normalizeRoostSessionEntry(item.primary.businessId, projected));
    }
    return entries;
  };

  const teardownLeader = (target: LeaderRuntime | undefined): Promise<void> => {
    if (!target) return Promise.resolve();
    if (!target.teardownPromise) {
      target.teardownPromise = (async () => {
        try {
          await target.runtime.runPromise(Fiber.interrupt(target.healthFiber)).catch(() => {});
          if (target.missingStreamProbeFiber) {
            await target.runtime
              .runPromise(Fiber.interrupt(target.missingStreamProbeFiber))
              .catch(() => {});
          }
          await target.runtime
            .runPromise(Scope.close(target.scope, Exit.failCause(Cause.empty)))
            .catch(() => {});
        } finally {
          await target.runtime.dispose().catch(() => {});
        }
      })();
    }
    return target.teardownPromise;
  };

  const teardownLeaderRuntime = (): Promise<void> => {
    const active = leaderRuntime;
    const booting = bootingLeader;
    leaderRuntime = undefined;
    bootingLeader = undefined;
    syncedLastErrorRef = undefined;
    isLeader = false;
    const targets = [active, booting].filter(
      (target, index, list): target is LeaderRuntime =>
        target !== undefined && list.indexOf(target) === index
    );
    if (targets.length === 0) return activeTeardown;
    const closing = Promise.all(targets.map((target) => teardownLeader(target))).then(
      () => undefined
    );
    activeTeardown = activeTeardown.then(
      () => closing,
      () => closing
    );
    return closing;
  };

  const latchRefusal = (error: RoostCloudHistoryRequestError): void => {
    if (refusedError) return;
    refusedError = error;
    report({ phase: 'refused', httpStatus: error.status }, error);
    for (const [, pending] of pendingChannelRequests) {
      pending.reject(error);
    }
    pendingChannelRequests.clear();
    postChannel({
      kind: 'sync-status',
      fromTabId: tabId,
      status,
      initialized: false,
    });
    releaseLockResolve?.();
    void teardownLeaderRuntime();
  };

  const mapHealthToSyncState = (health: ExplicitDurableHealth): void => {
    if (refusedError) return;
    if (syncedLastErrorRef !== undefined && health.lastError !== syncedLastErrorRef) {
      syncedLastErrorRef = undefined;
    }
    const err =
      syncedLastErrorRef !== undefined &&
      health.lastError === syncedLastErrorRef &&
      health.ready &&
      health.online
        ? undefined
        : health.lastError;
    const httpStatus = getTransportErrorStatus(err);
    const writeBlockedErr = health.writeBlocked && isWriteBlockedTransportError(err);
    if (writeBlockedErr) {
      if (health.ready && health.online) {
        report({ phase: 'ready', ...(httpStatus !== undefined ? { httpStatus } : {}) }, undefined);
      } else {
        report({ phase: 'retrying' }, new RoostCloudHistoryTransportError());
      }
      return;
    }
    if (
      httpStatus === 401 ||
      httpStatus === 403 ||
      httpStatus === 410 ||
      (httpStatus === 404 && health.status === 'error')
    ) {
      latchRefusal(new RoostCloudHistoryRequestError(httpStatus));
      return;
    }
    if (health.ready && health.online && !err) {
      report(
        { phase: health.pendingLocalCount > 0 ? 'syncing' : 'ready' },
        undefined
      );
      return;
    }
    if (
      !health.online ||
      health.status === 'disconnected' ||
      health.status === 'error' ||
      (health.status === 'reconnecting' && err !== undefined) ||
      (!health.ready && err !== undefined)
    ) {
      const retryStatus =
        httpStatus !== undefined && !isTerminalRefusalStatus(httpStatus) ? httpStatus : undefined;
      report(
        { phase: 'retrying', ...(retryStatus !== undefined ? { httpStatus: retryStatus } : {}) },
        retryStatus !== undefined
          ? new RoostCloudHistoryRequestError(retryStatus)
          : new RoostCloudHistoryTransportError()
      );
      return;
    }
    if (status.phase !== 'retrying') {
      report({ phase: 'syncing' });
    }
  };

  const fetchOneBackwardPageOnLeader = async (
    local: OpenedLocalReplica,
    leader: LeaderRuntime,
    notifyObservers = true
  ): Promise<{ fetched: boolean; reachedStart: boolean }> => {
    assertNotRefused();
    const state = await readBackwardState(local, leader.streamUrl);
    if (state.reachedStart) return { fetched: false, reachedStart: true };
    const page = await leader.runtime
      .runPromise(
        leader.durableStream.readBackwardMessages({
          ...(state.beforeOffset ? { before: state.beforeOffset } : {}),
          pageBytes: BACKWARD_PAGE_BYTES,
        })
      )
      .catch((error) => {
        if (refusedError) throw refusedError;
        const classified = normalizeReplicaFailure(error);
        const st = extractHttpStatus(classified);
        if (isTerminalRefusalStatus(st)) {
          const refusal =
            classified instanceof RoostCloudHistoryRequestError
              ? classified
              : new RoostCloudHistoryRequestError(st);
          latchRefusal(refusal);
          throw refusal;
        }
        throw classified;
      });
    if (page.items.length > 0) {
      await local.explicitSync.importRemoteBatch(local.stream, local.scope, page.items, true);
      await local.history.catchUpIndex();
    }
    const madeNoProgress =
      state.beforeOffset !== undefined && page.startOffset === state.beforeOffset;
    const reachedStart = Boolean(
      page.atStart || page.atRetainedStart || !page.startOffset || madeNoProgress
    );
    const nextState: BackwardReplicaState = {
      version: 1,
      streamUrl: leader.streamUrl,
      initialized: true,
      reachedStart,
      ...(!reachedStart && page.startOffset ? { beforeOffset: page.startOffset } : {}),
    };
    await saveBackwardState(local, nextState);
    if (notifyObservers && page.items.length > 0) {
      notifyLocalChange({ kind: 'structure' }, false);
      postChannel({ kind: 'remote-applied', fromTabId: tabId });
    }
    return { fetched: page.items.length > 0, reachedStart };
  };

  const runBackwardOp = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = backwardOpSerial.then(operation, operation);
    backwardOpSerial = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };

  const backfillPrefixGapsOnLeader = async (
    local: OpenedLocalReplica,
    leader: LeaderRuntime
  ): Promise<void> => {
    if (prefixBackfillInFlight || abort.signal.aborted) return;
    prefixBackfillInFlight = true;
    try {
      await runBackwardOp(async () => {
        for (let page = 0; page < MAX_PREFIX_BACKFILL_PAGES; page += 1) {
          if (abort.signal.aborted) return;
          if (!(await hasSameTurnSequenceGaps(local))) return;
          const result = await fetchOneBackwardPageOnLeader(local, leader);
          if (result.reachedStart) return;
        }
      });
    } catch (error) {
      if (!abort.signal.aborted) {
        console.warn('Roost prefix gap backfill failed', {
          workspaceId: options.workspaceId,
          sessionId: options.sessionId,
          error,
        });
      }
    } finally {
      prefixBackfillInFlight = false;
    }
  };

  const fetchOlderUntilSatisfiedOnLeader = async (
    local: OpenedLocalReplica,
    leader: LeaderRuntime,
    isSatisfied: () => Promise<boolean>
  ): Promise<void> => {
    await runBackwardOp(async () => {
      for (let step = 0; step < MAX_TAIL_JOIN_PAGES; step += 1) {
        assertOpen();
        if (await isSatisfied()) break;
        const result = await fetchOneBackwardPageOnLeader(local, leader, false);
        if (result.reachedStart) break;
      }
      if (await hasSameTurnSequenceGaps(local)) {
        for (let step = 0; step < MAX_PREFIX_BACKFILL_PAGES; step += 1) {
          assertOpen();
          const result = await fetchOneBackwardPageOnLeader(local, leader, false);
          if (result.reachedStart || !(await hasSameTurnSequenceGaps(local))) break;
        }
      }
    });
  };

  const backfillToStartOnLeader = async (
    local: OpenedLocalReplica,
    leader: LeaderRuntime
  ): Promise<void> => {
    await runBackwardOp(async () => {
      for (;;) {
        assertOpen();
        const result = await fetchOneBackwardPageOnLeader(local, leader, false);
        if (result.reachedStart) break;
      }
    });
  };

  const awaitUploadedOnLeader = async (
    leader: LeaderRuntime,
    signal?: AbortSignal
  ): Promise<boolean> => {
    if (abort.signal.aborted || signal?.aborted) return false;
    const combinedSignal = signal ? AbortSignal.any([abort.signal, signal]) : abort.signal;
    await leader.runtime
      .runPromise(leader.durableStream.nudgeLocalWrite, { signal: combinedSignal })
      .catch(() => {});
    if (combinedSignal.aborted) return false;
    const outcome = await leader.runtime
      .runPromise(leader.durableStream.awaitUploaded, { signal: combinedSignal })
      .catch(() => ({ kind: 'offline' as const, pendingLocalCount: 1 }));
    return outcome.kind === 'acked';
  };

  const sendFollowerRequest = <TResponse extends SyncChannelMessage>(
    buildRequest: (requestId: string) => SyncChannelMessage,
    matchesResponse: (msg: SyncChannelMessage) => msg is TResponse,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<TResponse | 'promoted'> => {
    if (!channel) return Promise.resolve('promoted');
    const requestId = createTabId();
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        pendingChannelRequests.delete(requestId);
        leaderPromotedWakes.delete(onPromoted);
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        abort.signal.removeEventListener('abort', onAbort);
      };
      const finish = (value: TResponse | 'promoted') => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onPromoted = () => finish('promoted');
      const onAbort = () => fail(new DOMException('Aborted', 'AbortError'));
      const timer = setTimeout(() => {
        fail(Object.assign(new Error('Roost leader request timed out'), { name: 'TimeoutError' }));
      }, timeoutMs);
      const request = buildRequest(requestId);
      pendingChannelRequests.set(requestId, {
        kind: request.kind,
        resolve: (msg) => {
          if (matchesResponse(msg)) finish(msg);
        },
        reject: fail,
        resend: () => {
          if (!settled) postChannel(request);
        },
      });
      leaderPromotedWakes.add(onPromoted);
      signal?.addEventListener('abort', onAbort, { once: true });
      abort.signal.addEventListener('abort', onAbort, { once: true });
      postChannel(request);
    });
  };

  const startLeaderRuntime = async (): Promise<LeaderRuntime> => {
    assertOpen();
    if (status.phase === 'idle') report({ phase: 'checking' });
    const local = await ensureLocal();
    const initialAccess = await options.resolveStreamsTransport({ signal: abort.signal });
    assertOpen();

    const streamUrl = createLoroStreamUrl({
      bucketId,
      streamId: physicalStreamId,
      baseUrl: initialAccess.gatewayBaseUrl,
    });
    currentStreamUrl = streamUrl;

    const authCallback = async (
      context?: {
        readonly reason: 'request' | 'unauthorized';
        readonly status?: 401 | 403;
        readonly previousToken?: string;
      },
      signal?: AbortSignal
    ): Promise<string> => {
      const combinedSignal = signal ? AbortSignal.any([abort.signal, signal]) : abort.signal;
      try {
        const access = await options.resolveStreamsTransport({
          forceRefresh: context?.reason === 'unauthorized',
          signal: combinedSignal,
        });
        return access.token;
      } catch (error) {
        const st = extractHttpStatus(error);
        if (!abort.signal.aborted && isTerminalRefusalStatus(st)) {
          const refusal =
            error instanceof RoostCloudHistoryRequestError
              ? error
              : new RoostCloudHistoryRequestError(st);
          latchRefusal(refusal);
          throw refusal;
        }
        throw error;
      }
    };

    const wsOptions: StreamsWebSocketOptions | undefined =
      options.webSocket ??
      (options.webSocketEnabled === true && options.wsAuthPoolKey
        ? loroStreamsWebSocketOptions(
            true,
            initialAccess.gatewayBaseUrl,
            options.wsAuthPoolKey,
            createLoroStreamsWebSocketAuth(authCallback)
          ).webSocket
        : undefined);

    const shardUrls = getLoroStreamsShardUrls(
      initialAccess.gatewayBaseUrl,
      initialAccess.shardHostSuffix
    );

    const persistence: ExplicitDurablePersistence = {
      load: (io) =>
        io.fromPromise(async () => {
          const raw = await readIndexJson<unknown>(
            local.stream,
            EXPLICIT_CURSOR_TABLE,
            local.remoteId
          );
          return decodeStoredCursor(raw, streamUrl);
        }),
      checkpoint: ({ cursor }, io) =>
        io.fromPromise(async () => {
          await writeIndexJson(local.stream, EXPLICIT_CURSOR_TABLE, local.remoteId, {
            version: 1,
            streamUrl: cursor.streamUrl,
            nextOffset: cursor.nextOffset,
            updatedAtMs: cursor.updatedAtMs,
          });
          options.onSyncState?.({ checkpoint: cursor.nextOffset });
        }),
    };

    let activeLeader: LeaderRuntime | undefined;
    tailJoinPages = 0;

    const adapter: ExplicitDurableAdapter<BatchReceiptEntry[]> = {
      pullPendingBatch: (io, { maxPlaintextBytes }) =>
        io.fromPromise(async () => {
          const maxBytes = Math.min(maxPlaintextBytes, ROOST_STREAM_MAX_BATCH_PLAINTEXT_BYTES);
          const batch = await local.explicitSync.pullPendingBatch(local.stream, local.scope, {
            maxBytes,
            partial: true,
          });
          return batch ? { items: batch.items, receipt: batch.receipt } : null;
        }),
      ackPendingBatch: (receipt, _ack, io) =>
        io.fromPromise(async () => {
          await local.explicitSync.confirmPendingBatch(local.scope, receipt);
        }),
      applyRemoteBatch: (items, context: ExplicitDurableApplyContext, io) =>
        io.fromPromise(async () => {
          if (items.length > 0) {
            await local.explicitSync.importRemoteBatch(local.stream, local.scope, items, true);
            await local.history.catchUpIndex();
          }
          const prevBackward = await readBackwardState(local, streamUrl);
          let stopBackward = false;
          let hasPendingDependencies = false;

          if (context.source === 'tail-join') {
            tailJoinPages += 1;
            const reachedStart = Boolean(
              context.atStart || context.atRetainedStart || !context.startOffset
            );
            const nextBackward: BackwardReplicaState = {
              version: 1,
              streamUrl,
              initialized: true,
              reachedStart,
              ...(!reachedStart && context.startOffset ? { beforeOffset: context.startOffset } : {}),
            };
            await saveBackwardState(local, nextBackward);
            hasPendingDependencies = await hasSameTurnSequenceGaps(local);
            if (reachedStart || tailJoinPages >= MAX_TAIL_JOIN_PAGES) {
              stopBackward = true;
            } else {
              const visibleCount = await local.history.countVisiblePrimaries(PAGE_SIZE);
              if (visibleCount >= PAGE_SIZE && !hasPendingDependencies) {
                stopBackward = true;
              }
            }
          } else {
            if (!prevBackward.initialized) {
              await saveBackwardState(local, {
                version: 1,
                streamUrl,
                initialized: true,
                reachedStart: prevBackward.reachedStart || context.atStart === true,
                ...(prevBackward.beforeOffset ? { beforeOffset: prevBackward.beforeOffset } : {}),
              });
            }
            hasPendingDependencies = await hasSameTurnSequenceGaps(local);
          }

          if (items.length > 0) {
            notifyLocalChange({ kind: 'structure' }, false);
            postChannel({ kind: 'remote-applied', fromTabId: tabId });
          }

          return {
            ...(stopBackward ? { stopBackward: true } : {}),
            ...(hasPendingDependencies ? { hasPendingDependencies: true } : {}),
          };
        }),
      subscribeLocalChanges: (notify) => {
        localWriteWakes.add(notify);
        return () => {
          localWriteWakes.delete(notify);
        };
      },
      onPendingDependencies: () => {
        if (activeLeader && !abort.signal.aborted) {
          void backfillPrefixGapsOnLeader(local, activeLeader);
        }
      },
    };

    const runtime = ManagedRuntime.make(streamsAuthLegacy(authCallback));
    const scope = await runtime.runPromise(Scope.make());
    const readyAbort = new AbortController();
    const onReplicaAbortForReady = () => readyAbort.abort();
    abort.signal.addEventListener('abort', onReplicaAbortForReady, { once: true });
    let initialHealthFailure: unknown;
    try {
      const durableStream = await runtime.runPromise(
        makeDurableStream<BatchReceiptEntry[]>({
          mode: 'explicit',
          initialReadStrategy: 'tail-join',
          allowMissingStream: true,
          streamUrl,
          ...(shardUrls ? { shardUrls } : {}),
          ...(wsOptions ? { webSocket: wsOptions } : {}),
          ...(options.fetch ? { fetch: options.fetch } : {}),
          maxBatchPlaintextBytes: ROOST_STREAM_MAX_BATCH_PLAINTEXT_BYTES,
          backwardPageBytes: BACKWARD_PAGE_BYTES,
          adapter,
          persistence,
        }).pipe(Effect.provideService(Scope.Scope, scope))
      );
      const subscription = await runtime.runPromise(
        durableStream.join.pipe(Effect.provideService(Scope.Scope, scope))
      );
      const handleInitialHealth = (health: ExplicitDurableHealth): void => {
        if (refusedError) {
          initialHealthFailure ??= refusedError;
          readyAbort.abort();
          return;
        }
        mapHealthToSyncState(health);
        if (refusedError) {
          initialHealthFailure ??= refusedError;
          readyAbort.abort();
          return;
        }
        if (health.ready && status.phase !== 'retrying') {
          postChannel({
            kind: 'sync-status',
            fromTabId: tabId,
            status,
            initialized: true,
          });
          return;
        }
        if (leaderRuntime && leaderRuntime === activeLeader && status.phase === 'retrying') {
          postChannel({
            kind: 'sync-status',
            fromTabId: tabId,
            status,
            initialized: false,
          });
          return;
        }
        if (health.lastError && !initialHealthFailure) {
          const writeBlockedErr =
            health.writeBlocked && isWriteBlockedTransportError(health.lastError);
          if (writeBlockedErr && health.ready && health.online) return;
          const httpStatus = getTransportErrorStatus(health.lastError);
          if (
            !writeBlockedErr &&
            (httpStatus === 401 ||
              httpStatus === 403 ||
              httpStatus === 410 ||
              (httpStatus === 404 && health.status === 'error'))
          ) {
            const refusal = new RoostCloudHistoryRequestError(httpStatus);
            latchRefusal(refusal);
            initialHealthFailure = refusal;
            readyAbort.abort();
          } else {
            initialHealthFailure =
              httpStatus !== undefined && !writeBlockedErr
                ? new RoostCloudHistoryRequestError(httpStatus)
                : new RoostCloudHistoryTransportError();
            readyAbort.abort();
          }
        }
      };
      const healthFiber = await runtime.runPromise(
        EffectStream.runForEach(subscription.healthChanges, (health) =>
          Effect.sync(() => handleInitialHealth(health))
        ).pipe(
          Effect.catchCause(() => Effect.void),
          Effect.forkIn(scope)
        )
      );
      const missingStreamProbeFiber = await runtime.runPromise(
        Effect.gen(function* () {
          let delayMs = 1_000;
          while (!abort.signal.aborted && !refusedError && !subscription.health.streamExists) {
            yield* Effect.sleep(Duration.millis(delayMs));
            if (abort.signal.aborted || refusedError || subscription.health.streamExists) break;
            yield* durableStream.nudgeRead.pipe(Effect.catchCause(() => Effect.void));
            delayMs = Math.min(5_000, delayMs * 2);
          }
        }).pipe(
          Effect.catchCause(() => Effect.void),
          Effect.forkIn(scope)
        )
      );
      if (abort.signal.aborted) {
        throw new Error('Roost history replica is disposed');
      }
      const nextLeader: LeaderRuntime = {
        streamUrl,
        durableStream,
        subscription,
        scope,
        runtime,
        healthFiber,
        missingStreamProbeFiber,
      };
      activeLeader = nextLeader;
      bootingLeader = nextLeader;
      handleInitialHealth(subscription.health);

      try {
        await runtime.runPromise(subscription.awaitReady, { signal: readyAbort.signal });
      } catch (error) {
        if (refusedError) throw refusedError;
        if (initialHealthFailure) throw initialHealthFailure;
        if (error instanceof DurableFailure) {
          if (isWriteBlockedTransportError(error.transport)) {
            throw new RoostCloudHistoryTransportError();
          }
          const st = getTransportErrorStatus(error.transport);
          if (st !== undefined) throw new RoostCloudHistoryRequestError(st);
        }
        throw error;
      }
      if (refusedError) throw refusedError;
      if (initialHealthFailure) throw initialHealthFailure;
      const backState = await readBackwardState(local, streamUrl);
      if (!backState.initialized) {
        await saveBackwardState(local, {
          version: 1,
          streamUrl,
          initialized: true,
          reachedStart: !subscription.health.streamExists,
          ...(backState.beforeOffset ? { beforeOffset: backState.beforeOffset } : {}),
        });
      }
      if (abort.signal.aborted) throw new Error('Roost history replica is disposed');
      if (refusedError) throw refusedError;
      if (bootingLeader === nextLeader) bootingLeader = undefined;
      leaderRuntime = nextLeader;
      mapHealthToSyncState(subscription.health);
      postChannel({
        kind: 'sync-status',
        fromTabId: tabId,
        status,
        initialized: true,
      });
      return nextLeader;
    } catch (error) {
      if (bootingLeader === activeLeader) bootingLeader = undefined;
      if (leaderRuntime === activeLeader) leaderRuntime = undefined;
      if (activeLeader) {
        await teardownLeader(activeLeader);
      } else {
        await runtime.runPromise(Scope.close(scope, Exit.void)).catch(() => {});
        await runtime.dispose().catch(() => {});
      }
      throw error;
    } finally {
      abort.signal.removeEventListener('abort', onReplicaAbortForReady);
    }
  };

  const ensureLeadershipStarted = (): void => {
    if (abort.signal.aborted) return;
    if (refusedError) {
      leaderReadyPromise = Promise.reject(refusedError);
      void leaderReadyPromise.catch(() => {});
      return;
    }
    if (leaderStarted) return;
    leaderStarted = true;
    lastAttemptWasLeader = false;
    const attemptSeq = ++leaderAttemptSeq;
    leaderReadyPromise = new Promise<void>((resolve, reject) => {
      leaderReadyResolve = resolve;
      leaderReadyReject = reject;
    });
    void leaderReadyPromise.catch(() => {});

    const runAsLeader = async (): Promise<void> => {
      if (abort.signal.aborted) {
        leaderReadyReject?.(new Error('Roost history replica is disposed'));
        return;
      }
      if (refusedError) {
        leaderReadyReject?.(refusedError);
        return;
      }
      isLeader = true;
      lastAttemptWasLeader = true;
      postChannel({ kind: 'leader-announced', fromTabId: tabId });
      for (const wake of leaderPromotedWakes) wake();
      let runSucceeded = false;
      let runError: unknown;
      try {
        await startLeaderRuntime();
        runSucceeded = true;
        leaderReadyResolve?.();
        await new Promise<void>((resolve) => {
          releaseLockResolve = resolve;
          if (abort.signal.aborted || refusedError) {
            resolve();
            return;
          }
          abort.signal.addEventListener('abort', () => resolve(), { once: true });
        });
      } catch (error) {
        runError = error;
        if (!abort.signal.aborted) {
          const classified = normalizeReplicaFailure(error);
          const st = extractHttpStatus(classified);
          if (isTerminalRefusalStatus(st)) {
            const refusal =
              classified instanceof RoostCloudHistoryRequestError
                ? classified
                : new RoostCloudHistoryRequestError(st);
            latchRefusal(refusal);
          } else if (classified instanceof RoostCloudHistoryRequestError) {
            report({ phase: 'retrying', httpStatus: classified.status }, classified);
          } else {
            report({ phase: 'retrying' }, classified);
          }
          runError = refusedError ?? classified;
        }
      } finally {
        await teardownLeaderRuntime();
        if (attemptSeq === leaderAttemptSeq && !abort.signal.aborted && !refusedError) {
          leaderStarted = false;
        }
        if (!runSucceeded) {
          leaderReadyReject?.(
            refusedError ?? runError ?? new Error('Roost history replica is disposed')
          );
        }
      }
    };

    const locks = !options.disableWebLocks ? globalThis.navigator?.locks : undefined;
    if (locks && typeof locks.request === 'function') {
      const run = locks
        .request(lockName, { signal: abort.signal }, () => runAsLeader())
        .catch((error) => {
          if (!abort.signal.aborted && error instanceof Error && error.name !== 'AbortError') {
            if (attemptSeq === leaderAttemptSeq && !refusedError) leaderStarted = false;
            leaderReadyReject?.(normalizeReplicaFailure(error));
          }
        });
      activeLeaderRun = run.then(() => undefined);
    } else {
      activeLeaderRun = runAsLeader();
    }
  };

  const serializeChannelError = (error: unknown) => {
    if (refusedError) {
      return {
        error: refusedError.message,
        httpStatus: refusedError.status,
        refused: true,
      };
    }
    const classified = normalizeReplicaFailure(error);
    const httpStatus = extractHttpStatus(classified);
    const refused = isTerminalRefusalStatus(httpStatus);
    return {
      error: classified.message,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(refused ? { refused: true } : {}),
      ...(classified instanceof RoostCloudHistoryTransportError ? { transportError: true } : {}),
    };
  };

  const deserializeChannelError = (
    reply: {
      readonly error?: string;
      readonly httpStatus?: number;
      readonly refused?: boolean;
      readonly transportError?: boolean;
    },
    fallbackMessage: string
  ): Error => {
    if (reply.refused && isTerminalRefusalStatus(reply.httpStatus)) {
      const refusal = refusedError ?? new RoostCloudHistoryRequestError(reply.httpStatus);
      refusedError = refusal;
      report({ phase: 'refused', httpStatus: refusal.status }, refusal);
      for (const [, pending] of pendingChannelRequests) pending.reject(refusal);
      pendingChannelRequests.clear();
      return refusal;
    }
    if (reply.httpStatus !== undefined) {
      return new RoostCloudHistoryRequestError(reply.httpStatus);
    }
    if (reply.transportError) {
      return new RoostCloudHistoryTransportError();
    }
    return new Error(reply.error ?? fallbackMessage);
  };

  const applyFollowerSyncStatus = (nextStatus: RoostCloudSyncState): void => {
    if (refusedError) return;
    if (nextStatus.phase === 'refused' && isTerminalRefusalStatus(nextStatus.httpStatus)) {
      const refusal = new RoostCloudHistoryRequestError(nextStatus.httpStatus);
      refusedError = refusal;
      report(nextStatus, refusal);
      for (const [, pending] of pendingChannelRequests) pending.reject(refusal);
      pendingChannelRequests.clear();
      return;
    }
    if (nextStatus.phase === 'retrying') {
      const retryStatus =
        nextStatus.httpStatus !== undefined && !isTerminalRefusalStatus(nextStatus.httpStatus)
          ? nextStatus.httpStatus
          : undefined;
      const failure =
        retryStatus !== undefined
          ? new RoostCloudHistoryRequestError(retryStatus)
          : new RoostCloudHistoryTransportError();
      report(
        { phase: 'retrying', ...(retryStatus !== undefined ? { httpStatus: retryStatus } : {}) },
        failure
      );
      return;
    }
    report(nextStatus, undefined);
  };

  const getRefusedError = (): RoostCloudHistoryRequestError | undefined => refusedError;

  const awaitReadyLeaderOnChannel = async (): Promise<LeaderRuntime | undefined> => {
    if (leaderRuntime) return leaderRuntime;
    if (isLeader && leaderReadyPromise) {
      await leaderReadyPromise.catch(() => undefined);
    }
    return leaderRuntime;
  };

  if (channel) {
    channel.addEventListener('message', (event: MessageEvent<SyncChannelMessage>) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object' || msg.fromTabId === tabId || abort.signal.aborted)
        return;

      if ('requestId' in msg && typeof msg.requestId === 'string') {
        const pending = pendingChannelRequests.get(msg.requestId);
        if (pending) {
          pending.resolve(msg);
          return;
        }
      }

      if (msg.kind === 'leader-announced' && !isLeader) {
        for (const pending of [...pendingChannelRequests.values()]) {
          pending.resend();
        }
        return;
      }

      if (msg.kind === 'remote-applied') {
        notifyLocalChange({ kind: 'structure' }, false);
        return;
      }

      if (msg.kind === 'sync-status' && !isLeader) {
        applyFollowerSyncStatus(msg.status);
        if (msg.initialized || msg.status.phase === 'refused') {
          for (const pending of [...pendingChannelRequests.values()]) {
            if (pending.kind === 'request-sync-status') {
              pending.resolve(msg);
            }
          }
        }
        return;
      }

      if (refusedError) {
        if (msg.kind === 'request-sync-status') {
          postChannel({
            kind: 'sync-status',
            fromTabId: tabId,
            requestId: msg.requestId,
            status: { phase: 'refused', httpStatus: refusedError.status },
            initialized: false,
          });
        } else if (msg.kind === 'request-older') {
          postChannel({
            kind: 'older-done',
            fromTabId: tabId,
            requestId: msg.requestId,
            ok: false,
            ...serializeChannelError(refusedError),
          });
        } else if (msg.kind === 'request-backfill') {
          postChannel({
            kind: 'backfill-done',
            fromTabId: tabId,
            requestId: msg.requestId,
            ok: false,
            ...serializeChannelError(refusedError),
          });
        } else if (msg.kind === 'request-upload-ack') {
          postChannel({
            kind: 'upload-acked',
            fromTabId: tabId,
            requestId: msg.requestId,
            acked: false,
          });
        }
        return;
      }

      if (msg.kind === 'local-write') {
        if (isLeader) {
          for (const wake of localWriteWakes) wake();
          if (leaderRuntime) {
            void leaderRuntime.runtime
              .runPromise(leaderRuntime.durableStream.nudgeLocalWrite)
              .catch(() => {});
          }
        }
        notifyLocalChange({ kind: 'structure' }, isLeader);
        return;
      }

      if (!isLeader) return;

      if (msg.kind === 'request-refresh') {
        if (leaderRuntime) {
          void leaderRuntime.runtime.runPromise(leaderRuntime.durableStream.nudgeRead).catch(() => {});
          void leaderRuntime.runtime
            .runPromise(leaderRuntime.durableStream.nudgeLocalWrite)
            .catch(() => {});
        }
        return;
      }

      if (msg.kind === 'request-sync-status') {
        void (async () => {
          const activeLeader = await awaitReadyLeaderOnChannel();
          const refused = getRefusedError();
          if (refused) {
            postChannel({
              kind: 'sync-status',
              fromTabId: tabId,
              requestId: msg.requestId,
              status: { phase: 'refused', httpStatus: refused.status },
              initialized: false,
            });
            return;
          }
          if (!activeLeader) {
            postChannel({
              kind: 'sync-status',
              fromTabId: tabId,
              requestId: msg.requestId,
              status,
              initialized: false,
            });
            return;
          }
          const local = await ensureLocal();
          const back = await readBackwardState(local, activeLeader.streamUrl);
          postChannel({
            kind: 'sync-status',
            fromTabId: tabId,
            requestId: msg.requestId,
            status,
            initialized: back.initialized,
          });
        })().catch(() => {});
        return;
      }

      if (msg.kind === 'request-older') {
        void (async () => {
          try {
            const activeLeader = await awaitReadyLeaderOnChannel();
            if (refusedError) throw refusedError;
            if (!activeLeader) throw new RoostCloudHistoryTransportError();
            const local = await ensureLocal();
            await runBackwardOp(async () => {
              await fetchOneBackwardPageOnLeader(local, activeLeader, false);
            });
            postChannel({
              kind: 'older-done',
              fromTabId: tabId,
              requestId: msg.requestId,
              ok: true,
            });
          } catch (error) {
            postChannel({
              kind: 'older-done',
              fromTabId: tabId,
              requestId: msg.requestId,
              ok: false,
              ...serializeChannelError(error),
            });
          }
        })();
        return;
      }

      if (msg.kind === 'request-backfill') {
        void (async () => {
          try {
            const activeLeader = await awaitReadyLeaderOnChannel();
            if (refusedError) throw refusedError;
            if (!activeLeader) throw new RoostCloudHistoryTransportError();
            const local = await ensureLocal();
            await backfillToStartOnLeader(local, activeLeader);
            postChannel({
              kind: 'backfill-done',
              fromTabId: tabId,
              requestId: msg.requestId,
              ok: true,
            });
          } catch (error) {
            postChannel({
              kind: 'backfill-done',
              fromTabId: tabId,
              requestId: msg.requestId,
              ok: false,
              ...serializeChannelError(error),
            });
          }
        })();
        return;
      }

      if (msg.kind === 'request-upload-ack') {
        void (async () => {
          const activeLeader = await awaitReadyLeaderOnChannel();
          const acked =
            !refusedError && activeLeader ? await awaitUploadedOnLeader(activeLeader) : false;
          postChannel({
            kind: 'upload-acked',
            fromTabId: tabId,
            requestId: msg.requestId,
            acked,
          });
        })();
      }
    });
  }

  const ensureBackwardSatisfied = async (
    local: OpenedLocalReplica,
    isSatisfied: () => Promise<boolean>
  ): Promise<void> => {
    for (let attempt = 0; attempt < MAX_TAIL_JOIN_PAGES; attempt += 1) {
      assertNotRefused();
      if (await isSatisfied()) return;
      const back = currentStreamUrl
        ? await readBackwardState(local, currentStreamUrl)
        : await readAnyBackwardState(local);
      if (back?.reachedStart) return;
      if (isLeader) {
        if (!leaderRuntime && leaderReadyPromise) await leaderReadyPromise;
        assertNotRefused();
        if (!leaderRuntime) throw new RoostCloudHistoryTransportError();
        await fetchOlderUntilSatisfiedOnLeader(local, leaderRuntime, isSatisfied);
        return;
      }
      if (!channel) {
        if (leaderReadyPromise) await leaderReadyPromise;
        assertNotRefused();
        if (isLeader && leaderRuntime) {
          await fetchOlderUntilSatisfiedOnLeader(local, leaderRuntime, isSatisfied);
        }
        return;
      }
      let reply: Extract<SyncChannelMessage, { kind: 'older-done' }> | 'promoted';
      try {
        reply = await sendFollowerRequest(
          (requestId) => ({ kind: 'request-older', fromTabId: tabId, requestId }),
          (msg): msg is Extract<SyncChannelMessage, { kind: 'older-done' }> =>
            msg.kind === 'older-done',
          LEADER_RPC_TIMEOUT_MS
        );
      } catch (error) {
        if (refusedError) throw refusedError;
        if (error instanceof Error && error.name === 'AbortError') throw error;
        throw new RoostCloudHistoryTransportError();
      }
      if (reply === 'promoted') {
        if (leaderReadyPromise) await leaderReadyPromise;
        assertNotRefused();
        continue;
      }
      if (!reply.ok) {
        throw deserializeChannelError(reply, 'Failed to page older Roost history');
      }
      await local.history.catchUpIndex();
    }
  };

  const toDirectoryPage = async (
    local: OpenedLocalReplica,
    page: VisiblePrimaryPage
  ): Promise<SessionHistoryDirectoryPage> => {
    const projected = await projectVisibleEntries(local, page.entries);
    const back = currentStreamUrl
      ? await readBackwardState(local, currentStreamUrl)
      : await readAnyBackwardState(local);
    const moreBehind = page.hasMore || !(back?.reachedStart ?? false);
    const cursor = page.oldestTurnId && moreBehind ? hex(page.oldestTurnId) : null;
    const hasMoreOlder = cursor !== null;
    const rows: SessionDirectoryRow[] = projected.map((entry, idx) =>
      createRoostDirectoryRow(
        undefined,
        entry,
        page.entries[idx] ? hex(page.entries[idx]!.primary.turnId) : undefined
      )
    );
    return {
      rows,
      hasMoreOlder,
      cursor,
    };
  };

  const decodeCursor = async (local: OpenedLocalReplica, cursor: string): Promise<Uint8Array> => {
    if (HEX_32.test(cursor)) return unhex(cursor);
    if (cursor.startsWith('id:')) {
      const businessId = cursor.slice(3);
      if (businessId) {
        const found = await local.history.readVisiblePrimaryTurnIdsByBusinessIds([businessId]);
        const turnId = found.get(businessId)?.at(-1);
        if (turnId) return turnId;
      }
    }
    throw new Error('Roost history page cursor is stale or unknown');
  };

  const probeRetryingLeader = async (): Promise<void> => {
    const leader = leaderRuntime;
    if (!isLeader || !leader || status.phase !== 'retrying') return;
    const isTerminalHealthRefusal = (health: ExplicitDurableHealth): boolean => {
      const staleStatus = getTransportErrorStatus(health.lastError);
      return (
        health.lastError !== undefined &&
        !(health.writeBlocked && isWriteBlockedTransportError(health.lastError)) &&
        (staleStatus === 401 ||
          staleStatus === 403 ||
          staleStatus === 410 ||
          (staleStatus === 404 && health.status === 'error'))
      );
    };
    try {
      const outcome = await leader.runtime.runPromise(leader.durableStream.sync, {
        signal: abort.signal,
      });
      if (refusedError) throw refusedError;
      if (leaderRuntime !== leader) throw new RoostCloudHistoryTransportError();
      if (outcome.kind === 'confirmed') {
        await leader.runtime.runPromise(leader.durableStream.nudgeRead).catch(() => {});
        const health = leader.subscription.health;
        if (!health.ready || !health.online) {
          throw new RoostCloudHistoryTransportError();
        }
        if (!isTerminalHealthRefusal(health) && health.lastError !== undefined) {
          syncedLastErrorRef = health.lastError;
        }
        mapHealthToSyncState(health);
        if (refusedError) throw refusedError;
        if (status.phase === 'retrying') {
          report({ phase: 'ready' }, undefined);
        }
        postChannel({
          kind: 'sync-status',
          fromTabId: tabId,
          status,
          initialized: true,
        });
        return;
      }
      throw new RoostCloudHistoryTransportError();
    } catch (error) {
      if (refusedError) throw refusedError;
      if (
        leaderRuntime === leader &&
        error instanceof DurableFailure &&
        isWriteBlockedTransportError(error.transport)
      ) {
        const health = leader.subscription.health;
        if (health.ready && health.online && health.streamExists) {
          await leader.runtime.runPromise(leader.durableStream.nudgeRead).catch(() => {});
          const postHealth = leader.subscription.health;
          if (!isTerminalHealthRefusal(postHealth) && postHealth.lastError !== undefined) {
            syncedLastErrorRef = postHealth.lastError;
          }
          mapHealthToSyncState(postHealth);
          if (refusedError) throw refusedError;
          if (status.phase === 'retrying' && postHealth.ready && postHealth.online) {
            const st = getTransportErrorStatus(error.transport);
            report({ phase: 'ready', ...(st !== undefined ? { httpStatus: st } : {}) }, undefined);
          }
          if (status.phase !== 'retrying') {
            postChannel({
              kind: 'sync-status',
              fromTabId: tabId,
              status,
              initialized: true,
            });
            return;
          }
        }
        const retryFailure = new RoostCloudHistoryTransportError();
        const st = getTransportErrorStatus(error.transport);
        const retryStatus = st !== undefined && !isTerminalRefusalStatus(st) ? st : undefined;
        report(
          { phase: 'retrying', ...(retryStatus !== undefined ? { httpStatus: retryStatus } : {}) },
          retryFailure
        );
        throw retryFailure;
      }
      const classified = normalizeReplicaFailure(error);
      const st = extractHttpStatus(classified);
      if (isTerminalRefusalStatus(st)) {
        const refusal =
          classified instanceof RoostCloudHistoryRequestError
            ? classified
            : new RoostCloudHistoryRequestError(st);
        latchRefusal(refusal);
        throw refusal;
      }
      if (classified instanceof RoostCloudHistoryRequestError) {
        report({ phase: 'retrying', httpStatus: classified.status }, classified);
        throw classified;
      }
      throw classified;
    }
  };

  const prepareLatestWindow = async (): Promise<void> => {
    assertNotRefused();
    ensureLeadershipStarted();
    const attempt = leaderReadyPromise;
    if (!usesWebLocks || !channel || isLeader || lastAttemptWasLeader) {
      await attempt;
      assertNotRefused();
      await probeRetryingLeader();
      assertNotRefused();
      return;
    }
    let reply: Extract<SyncChannelMessage, { kind: 'sync-status' }> | 'promoted';
    try {
      reply = await sendFollowerRequest(
        (requestId) => ({ kind: 'request-sync-status', fromTabId: tabId, requestId }),
        (msg): msg is Extract<SyncChannelMessage, { kind: 'sync-status' }> =>
          msg.kind === 'sync-status',
        INITIAL_WAIT_TIMEOUT_MS
      );
    } catch (error) {
      assertNotRefused();
      if (isLeader) {
        await leaderReadyPromise;
        assertNotRefused();
        await probeRetryingLeader();
        return;
      }
      if (error instanceof Error && error.name === 'AbortError') throw error;
      const failure = new RoostCloudHistoryTransportError();
      report({ phase: 'retrying' }, failure);
      throw failure;
    }
    if (reply === 'promoted') {
      await leaderReadyPromise;
      assertNotRefused();
      await probeRetryingLeader();
      return;
    }
    applyFollowerSyncStatus(reply.status);
    assertNotRefused();
    if (reply.status.phase === 'retrying' || !reply.initialized) {
      const retryStatus =
        reply.status.httpStatus !== undefined && !isTerminalRefusalStatus(reply.status.httpStatus)
          ? reply.status.httpStatus
          : undefined;
      const failure =
        retryStatus !== undefined
          ? new RoostCloudHistoryRequestError(retryStatus)
          : new RoostCloudHistoryTransportError();
      report(
        {
          phase: 'retrying',
          ...(retryStatus !== undefined ? { httpStatus: retryStatus } : {}),
        },
        failure
      );
      throw failure;
    }
  };

  const readPublishedSnapshot = async (): Promise<SessionEntry[]> => {
    await prepareLatestWindow();
    assertNotRefused();
    const local = await ensureLocal();
    await ensureBackfilledToStart(local);
    assertNotRefused();
    await local.history.catchUpIndex();
    const visible = await local.history.readVisiblePrimaries();
    return projectVisibleEntries(local, visible);
  };

  const readLatestDirectoryPage = async (limit: number): Promise<SessionHistoryDirectoryPage> => {
    const bounded = Math.max(1, Math.min(limit, SESSION_HISTORY_READ_MAX_PAGE));
    await prepareLatestWindow();
    assertNotRefused();
    const local = await ensureLocal();
    await ensureBackwardSatisfied(local, async () => {
      const count = await local.history.countVisiblePrimaries(bounded);
      return count >= bounded;
    });
    assertNotRefused();
    const page = await local.history.readVisiblePrimaryPage({ latest: true, limit: bounded });
    return toDirectoryPage(local, page);
  };

  const readOlderDirectoryPage = async (
    cursor: string,
    limit: number
  ): Promise<SessionHistoryDirectoryPage> => {
    const bounded = Math.max(1, Math.min(limit, SESSION_HISTORY_READ_MAX_PAGE));
    await prepareLatestWindow();
    assertNotRefused();
    const local = await ensureLocal();
    const before = await decodeCursor(local, cursor);
    await ensureBackwardSatisfied(local, async () => {
      const page = await local.history.readVisiblePrimaryPage({ before, limit: bounded });
      return page.entries.length >= bounded;
    });
    assertNotRefused();
    const page = await local.history.readVisiblePrimaryPage({ before, limit: bounded });
    return toDirectoryPage(local, page);
  };

  const toForwardDirectoryPage = async (
    local: OpenedLocalReplica,
    page: VisiblePrimaryPage,
    hasPreviousCursor: boolean
  ): Promise<SessionHistoryDirectoryPage> => {
    const projected = await projectVisibleEntries(local, page.entries);
    const olderCursor = hasPreviousCursor && page.oldestTurnId ? hex(page.oldestTurnId) : null;
    const forwardCursor = page.hasMore && page.newestTurnId ? hex(page.newestTurnId) : null;
    const rows: SessionDirectoryRow[] = projected.map((entry, idx) =>
      createRoostDirectoryRow(
        undefined,
        entry,
        page.entries[idx] ? hex(page.entries[idx]!.primary.turnId) : undefined
      )
    );
    return {
      rows,
      hasMoreOlder: olderCursor !== null,
      cursor: olderCursor,
      hasMoreNewer: forwardCursor !== null,
      forwardCursor,
    };
  };

  const ensureBackfilledToStart = async (local: OpenedLocalReplica): Promise<void> => {
    const back = currentStreamUrl
      ? await readBackwardState(local, currentStreamUrl)
      : await readAnyBackwardState(local);
    if (back?.reachedStart) return;
    if (isLeader) {
      if (!leaderRuntime && leaderReadyPromise) await leaderReadyPromise;
      assertNotRefused();
      if (!leaderRuntime) throw new RoostCloudHistoryTransportError();
      await backfillToStartOnLeader(local, leaderRuntime);
    } else if (channel) {
      let reply: Extract<SyncChannelMessage, { kind: 'backfill-done' }> | 'promoted';
      try {
        reply = await sendFollowerRequest(
          (requestId) => ({ kind: 'request-backfill', fromTabId: tabId, requestId }),
          (msg): msg is Extract<SyncChannelMessage, { kind: 'backfill-done' }> =>
            msg.kind === 'backfill-done',
          LEADER_RPC_TIMEOUT_MS * 4
        );
      } catch (error) {
        assertNotRefused();
        if (error instanceof Error && error.name === 'AbortError') throw error;
        throw new RoostCloudHistoryTransportError();
      }
      if (reply === 'promoted') {
        await leaderReadyPromise;
        assertNotRefused();
        if (leaderRuntime) await backfillToStartOnLeader(local, leaderRuntime);
      } else if (!reply.ok) {
        throw deserializeChannelError(reply, 'Failed to backfill Roost history');
      }
    }
  };

  const readOldestDirectoryPage = async (limit: number): Promise<SessionHistoryDirectoryPage> => {
    const bounded = Math.max(1, Math.min(limit, SESSION_HISTORY_READ_MAX_PAGE));
    await prepareLatestWindow();
    assertNotRefused();
    const local = await ensureLocal();
    await ensureBackfilledToStart(local);
    assertNotRefused();
    await local.history.catchUpIndex();
    const page = await local.history.readVisiblePrimaryPage({ oldest: true, limit: bounded });
    return toForwardDirectoryPage(local, page, false);
  };

  const readNewerDirectoryPage = async (
    cursor: string,
    limit: number
  ): Promise<SessionHistoryDirectoryPage> => {
    const bounded = Math.max(1, Math.min(limit, SESSION_HISTORY_READ_MAX_PAGE));
    await prepareLatestWindow();
    assertNotRefused();
    const local = await ensureLocal();
    const after = await decodeCursor(local, cursor);
    await local.history.catchUpIndex();
    const page = await local.history.readVisiblePrimaryPage({ after, limit: bounded });
    return toForwardDirectoryPage(local, page, true);
  };

  const readTurnById = async (turnId: string): Promise<SessionTurnRead> => {
    assertNotRefused();
    const local = await ensureLocal();
    const visible = await local.history.readVisibleByBusinessId(turnId);
    const entry = visible.at(-1);
    if (!entry) return { state: 'missing' };
    const [projected] = await projectVisibleEntries(local, [entry]);
    return projected ? { state: 'ready', turn: clone(projected) as SessionTurn } : { state: 'missing' };
  };

  const readTurnsByIds = async (
    turnIds: readonly string[]
  ): Promise<readonly SessionTurnRead[]> => {
    assertNotRefused();
    if (!turnIds.length) return [];
    const local = await ensureLocal();
    const idsMap = new Map<string, readonly Uint8Array[]>();
    for (let offset = 0; offset < turnIds.length; offset += 256) {
      const chunk = turnIds.slice(offset, offset + 256);
      const found = await local.history.readVisiblePrimaryTurnIdsByBusinessIds(chunk);
      for (const [businessId, list] of found) {
        idsMap.set(businessId, list);
      }
    }
    const physicalIds: Uint8Array[] = [];
    for (const id of turnIds) {
      const latest = idsMap.get(id)?.at(-1);
      if (latest) physicalIds.push(latest);
    }
    const primaries = physicalIds.length
      ? await local.history.readVisibleMessagesByTurnIds(physicalIds)
      : [];
    const visibleEntries: VisibleMessageEntry[] = await Promise.all(
      primaries.map(async (primary) => ({
        primary,
        states: await local.history.listStateSegments(primary.turnId),
      }))
    );
    const projected = await projectVisibleEntries(local, visibleEntries);
    const byId = new Map(projected.map((entry) => [entry.id, entry]));
    return turnIds.map((id) => {
      const entry = byId.get(id);
      return entry ? { state: 'ready', turn: clone(entry) as SessionTurn } : { state: 'missing' };
    });
  };

  const compareTurnOrder = async (
    leftTurnId: string,
    rightTurnId: string
  ): Promise<number | null> => {
    assertNotRefused();
    const local = await ensureLocal();
    const found = await local.history.readVisiblePrimaryTurnIdsByBusinessIds([
      leftTurnId,
      rightTurnId,
    ]);
    const left = found.get(leftTurnId)?.at(-1);
    const right = found.get(rightTurnId)?.at(-1);
    if (!left || !right) return null;
    const len = Math.min(left.length, right.length);
    for (let i = 0; i < len; i += 1) {
      if (left[i] !== right[i]) return left[i]! - right[i]!;
    }
    return left.length - right.length;
  };

  const history: SessionHistoryReader = {
    readMetadata: async () => {
      const all = await readPublishedSnapshot();
      return readSessionHistoryMetadata({
        readDirectory: () => all.map((entry, idx) => createRoostDirectoryRow(idx, entry)),
      });
    },
    count: async () => {
      assertNotRefused();
      const local = await ensureLocal();
      return local.history.countVisiblePrimaries();
    },
    readAt: async (position) => {
      const all = await readPublishedSnapshot();
      const entry = all[position];
      return entry ? { state: 'ready', turn: clone(entry) as SessionTurn } : { state: 'missing' };
    },
    readTurn: readTurnById,
    readTurns: readTurnsByIds,
    readRange: async (from, to) => {
      const all = await readPublishedSnapshot();
      const lo = Math.max(0, Math.min(from, all.length));
      const hi = Math.max(lo, Math.min(to, all.length));
      return all.slice(lo, hi).map((entry) => ({
        state: 'ready' as const,
        turn: clone(entry) as SessionTurn,
      }));
    },
    readDirectory: async (from, to) => {
      const all = await readPublishedSnapshot();
      const lo = Math.max(0, Math.min(from, all.length));
      const hi = Math.max(lo, Math.min(to, all.length));
      return all.slice(lo, hi).map((entry, offset) => createRoostDirectoryRow(lo + offset, entry));
    },
    readLatestDirectoryPage,
    readOlderDirectoryPage,
    readOldestDirectoryPage,
    readNewerDirectoryPage,
    compareTurnOrder,
    readAll: readPublishedSnapshot,
    readTurnOutput: async (userTurnId) => {
      assertNotRefused();
      const local = await ensureLocal();
      const visible = await local.history.readVisiblePrimaries();
      const entries = await projectVisibleEntries(local, visible);
      const rows = entries.map((entry, idx) => createRoostDirectoryRow(idx, entry));
      return selectTurnOutput(
        entries.length,
        userTurnId,
        (index) => rows[index]?.scalars,
        (index) => (entries[index] ? clone(entries[index]!) : undefined)
      );
    },
    observe(listener) {
      if (abort.signal.aborted) {
        return {
          initial: Promise.reject(new Error('Roost history replica is disposed')),
          unsubscribe: () => {},
        };
      }
      listeners.add(listener);
      ensureLeadershipStarted();
      const initialPage = readLatestDirectoryPage(PAGE_SIZE);
      let active = true;
      return {
        initial: initialPage.then((page) => page.rows.map((row) => clone(row))),
        initialPage,
        unsubscribe: () => {
          if (!active) return;
          active = false;
          listeners.delete(listener);
        },
      };
    },
  };

  const waitForUploadAck = async (
    timeoutMs?: number,
    signal?: AbortSignal
  ): Promise<boolean> => {
    if (abort.signal.aborted || signal?.aborted) return false;
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    const onReplicaAbort = () => controller.abort();
    signal?.addEventListener('abort', onExternalAbort, { once: true });
    abort.signal.addEventListener('abort', onReplicaAbort, { once: true });
    const boundedMs =
      timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : undefined;
    const timer =
      boundedMs !== undefined ? setTimeout(() => controller.abort(), boundedMs) : undefined;
    const raceAbort = <T>(work: Promise<T>): Promise<T | undefined> =>
      new Promise<T | undefined>((resolve) => {
        if (controller.signal.aborted) {
          resolve(undefined);
          return;
        }
        const onStop = () => resolve(undefined);
        controller.signal.addEventListener('abort', onStop, { once: true });
        work.then(
          (value) => {
            controller.signal.removeEventListener('abort', onStop);
            resolve(value);
          },
          () => {
            controller.signal.removeEventListener('abort', onStop);
            resolve(undefined);
          }
        );
      });
    try {
      ensureLeadershipStarted();
      if (isLeader) {
        if (leaderReadyPromise) await raceAbort(leaderReadyPromise);
        if (controller.signal.aborted) return false;
        if (leaderRuntime) {
          return (
            (await raceAbort(awaitUploadedOnLeader(leaderRuntime, controller.signal))) ?? false
          );
        }
        return false;
      }
      if (!channel) return false;
      const reply = await sendFollowerRequest(
        (requestId) => ({ kind: 'request-upload-ack', fromTabId: tabId, requestId }),
        (msg): msg is Extract<SyncChannelMessage, { kind: 'upload-acked' }> =>
          msg.kind === 'upload-acked',
        boundedMs ?? LEADER_RPC_TIMEOUT_MS,
        controller.signal
      );
      if (controller.signal.aborted) return false;
      if (reply === 'promoted') {
        if (leaderReadyPromise) await raceAbort(leaderReadyPromise);
        if (controller.signal.aborted) return false;
        if (leaderRuntime) {
          return (
            (await raceAbort(awaitUploadedOnLeader(leaderRuntime, controller.signal))) ?? false
          );
        }
        return false;
      }
      return reply.acked;
    } catch {
      return false;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onExternalAbort);
      abort.signal.removeEventListener('abort', onReplicaAbort);
    }
  };

  const findMatchingPrimarySegment = async (
    local: OpenedLocalReplica,
    businessId: string,
    normalizedEntry: unknown
  ): Promise<{ matched: { turnId: Uint8Array }; active: boolean } | 'conflict' | undefined> => {
    const primaries = (await local.history.listSegments('message', businessId)).filter((seg) =>
      isPrimarySegmentId(seg.segmentId)
    );
    if (primaries.length === 0) return undefined;
    let fallbackMatch: { turnId: Uint8Array } | undefined;
    for (let i = primaries.length - 1; i >= 0; i -= 1) {
      const candidate = primaries[i]!;
      if (!equal(toApplicationJson(candidate.content), normalizedEntry)) continue;
      const superseded = await local.history.isSuperseded(candidate.turnId);
      if (!superseded) return { matched: candidate, active: true };
      fallbackMatch ??= candidate;
    }
    if (fallbackMatch) return { matched: fallbackMatch, active: false };
    return 'conflict';
  };

  const acceptUserTurn = async (entry: SessionTurn): Promise<RoostAcceptedUserTurn> => {
    assertNotRefused();
    if (entry.role !== 'user' || !entry.id?.trim()) {
      throw new Error('Browser Roost direct write requires a valid user turn');
    }
    const normalizedEntry = toStorageJson(entry);
    ensureLeadershipStarted();
    const local = await ensureLocal();
    const matched = await findMatchingPrimarySegment(local, entry.id, normalizedEntry);
    let active = true;
    if (matched === 'conflict') {
      throw new StoreError('conflict', 'User turn identity conflict');
    }
    if (matched) {
      active = matched.active;
    } else {
      const latest = await local.history.latestSealedTurn();
      try {
        await local.history.accept(
          {
            kind: 'message',
            businessId: entry.id,
            segmentId: 'primary',
            parents: latest ? [latest] : [],
            content: fromApplicationJson(normalizedEntry),
          },
          { seal: true }
        );
        notifyLocalChange({ kind: 'structure', ids: [entry.id] });
      } catch (error) {
        if (error instanceof StoreError && error.code === 'conflict') {
          const raced = await findMatchingPrimarySegment(local, entry.id, normalizedEntry);
          if (raced && raced !== 'conflict') {
            active = raced.active;
          } else {
            throw error;
          }
        } else {
          throw error;
        }
      }
    }
    for (const wake of localWriteWakes) wake();
    if (isLeader && leaderRuntime) {
      void leaderRuntime.runtime
        .runPromise(leaderRuntime.durableStream.nudgeLocalWrite)
        .catch(() => {});
    }
    postChannel({ kind: 'local-write', fromTabId: tabId, turnId: entry.id });

    return { turnId: entry.id, active, waitForUploadAck };
  };

  const lookupUserTurn = async (entry: SessionTurn): Promise<SessionInputAcceptanceResult> => {
    assertNotRefused();
    await prepareLatestWindow();
    assertNotRefused();
    const normalizedEntry = toStorageJson(entry);
    const local = await ensureLocal();
    let matched = await findMatchingPrimarySegment(local, entry.id, normalizedEntry);
    if (!matched) {
      await ensureBackwardSatisfied(local, async () => {
        matched = await findMatchingPrimarySegment(local, entry.id, normalizedEntry);
        return matched !== undefined;
      });
      assertNotRefused();
      matched ??= await findMatchingPrimarySegment(local, entry.id, normalizedEntry);
    }
    if (!matched) return { status: 'unobserved' };
    if (matched === 'conflict') {
      throw new StoreError('conflict', 'User turn identity conflict');
    }
    return {
      status: 'accepted',
      turnId: entry.id,
      active: matched.active,
      localReplica: true,
      waitForUploadAck,
    };
  };

  const respondPermission = async (
    requestId: string,
    outcome: PermissionOutcome,
    opts?: { readonly turnId?: string }
  ): Promise<boolean> => {
    assertNotRefused();
    ensureLeadershipStarted();
    const local = await ensureLocal();
    let targetTurnId = opts?.turnId;
    let targetEntry: SessionEntry | undefined;

    if (targetTurnId) {
      const read = await readTurnById(targetTurnId);
      if (read.state === 'ready' && read.turn.role === 'assistant') {
        targetEntry = read.turn as SessionEntry;
      }
    } else {
      const page = await local.history.readVisiblePrimaryPage({ latest: true, limit: PAGE_SIZE });
      const entries = await projectVisibleEntries(local, page.entries);
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const candidate = entries[i]!;
        if (candidate.role !== 'assistant') continue;
        const matched = candidate.items?.some(
          (item) => item.type === 'tool_call' && item.permissionRequest?.requestId === requestId
        );
        if (matched) {
          targetEntry = candidate;
          targetTurnId = candidate.id;
          break;
        }
      }
    }

    if (!targetEntry || !targetTurnId) return false;
    const toolCall = targetEntry.items?.find(
      (item) => item.type === 'tool_call' && item.permissionRequest?.requestId === requestId
    );
    if (
      !toolCall ||
      toolCall.type !== 'tool_call' ||
      !toolCall.permissionRequest ||
      toolCall.permissionRequest.outcome !== undefined
    ) {
      return false;
    }

    await local.history.respondPermission({
      requestId,
      assistantBusinessId: targetTurnId,
      outcome: fromApplicationJson(toStorageJson(outcome)),
      parents: [],
    });
    notifyLocalChange({ kind: 'changed', ids: [targetTurnId] });
    for (const wake of localWriteWakes) wake();
    if (isLeader && leaderRuntime) {
      void leaderRuntime.runtime
        .runPromise(leaderRuntime.durableStream.nudgeLocalWrite)
        .catch(() => {});
    }
    postChannel({ kind: 'local-write', fromTabId: tabId, turnId: targetTurnId });
    return true;
  };

  const purgeLocalReplica = async (): Promise<void> => {
    const local = await ensureLocal();
    await local.lease.store.purgeStream(local.physicalStreamId);
    notifyLocalChange({ kind: 'structure' });
  };

  const refresh = (): void => {
    if (abort.signal.aborted) return;
    ensureLeadershipStarted();
    if (isLeader && leaderRuntime) {
      void leaderRuntime.runtime.runPromise(leaderRuntime.durableStream.nudgeRead).catch(() => {});
      void leaderRuntime.runtime
        .runPromise(leaderRuntime.durableStream.nudgeLocalWrite)
        .catch(() => {});
      return;
    }
    postChannel({ kind: 'request-refresh', fromTabId: tabId });
  };

  const dispose = (): void => {
    if (abort.signal.aborted) return;
    abort.abort();
    releaseLockResolve?.();
    const disposedErr = new Error('Roost history replica is disposed');
    leaderReadyReject?.(disposedErr);
    leaderReadyResolve = undefined;
    leaderReadyReject = undefined;
    for (const pending of pendingChannelRequests.values()) {
      pending.reject(disposedErr);
    }
    pendingChannelRequests.clear();
    listeners.clear();
    publicationListeners.clear();
    statusListeners.clear();
    localWriteWakes.clear();
    leaderPromotedWakes.clear();
    try {
      channel?.close();
    } catch {}
    channel = undefined;
    const leaderClose = teardownLeaderRuntime();
    void Promise.allSettled([activeLeaderRun, leaderClose, activeTeardown, backwardOpSerial]).then(
      async () => {
        await openedPromise?.catch(() => undefined);
        const local = openedLocal;
        openedLocal = undefined;
        if (local) void local.lease.release().catch(() => {});
      }
    );
  };

  return {
    history,
    watchPublication(listener) {
      publicationListeners.add(listener);
      return () => {
        publicationListeners.delete(listener);
      };
    },
    syncStatus: () => status,
    ownerReadAllowed: () => canReadRoostHistoryFromOwnerAfter(lastFailure),
    watchSyncStatus(listener) {
      statusListeners.add(listener);
      return () => {
        statusListeners.delete(listener);
      };
    },
    prepareLatestWindow,
    readPublishedSnapshot,
    acceptUserTurn,
    lookupUserTurn,
    respondPermission,
    purgeLocalReplica,
    refresh,
    dispose,
  };
}
