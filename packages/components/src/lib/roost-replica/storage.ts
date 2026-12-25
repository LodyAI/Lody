import { Identity, IndexedDbStorage, Store, type Stream } from '@loro-dev/roost';
import { LodyHistory, toApplicationJson } from '@loro-dev/roost/lody-history';
import { ExplicitSync, type WorkScope } from '@loro-dev/roost/sync';
import {
  ROOST_STREAM_PROGRESS_VERSION,
  isOutdatedRoostDownloadState,
  outdatedRoostCursorSawStream,
  type WorkspaceId,
} from '@lody/shared';

import { ROOST_HISTORY_REPLICA_DB_PREFIX, encryptedRoostReplicaDbName } from './db-names';

export { ROOST_HISTORY_REPLICA_DB_PREFIX, encryptedRoostReplicaDbName };
const ROOST_DEVICE_IDENTITY_STORAGE_KEY = 'lody:roost-device-identity-v1';

export const EXPLICIT_CURSOR_TABLE = 'lody_streams_explicit_cursor_v1';
export const BACKWARD_STATE_TABLE = 'lody_roost_replica_backward_v1';
export const LOCAL_UPLOAD_PENDING_TABLE = 'lody_roost_local_upload_pending_v1';
export const PAGE_SIZE = 40;
export const BACKWARD_PAGE_BYTES = 256 * 1024;
export const MAX_TAIL_JOIN_PAGES = 32;
export const MAX_PREFIX_BACKFILL_PAGES = 8;

export const encoder = new TextEncoder();
export const decoder = new TextDecoder();
export const HEX_32 = /^[0-9a-f]{32}$/;
const HEX_64 = /^[0-9a-f]{64}$/;

export const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');

export const unhex = (value: string): Uint8Array =>
  Uint8Array.from(value.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));

export const clone = <T>(value: T): T => structuredClone(value);

export const toStorageJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

export const createTabId = (): string => {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return hex(globalThis.crypto.getRandomValues(new Uint8Array(16)));
};

export function roostReplicaDbName(
  accountId: string | null | undefined,
  workspaceId: WorkspaceId
): string {
  return `${ROOST_HISTORY_REPLICA_DB_PREFIX}${accountId?.trim() || 'local'}:${workspaceId}`;
}

let cachedDeviceIdentity: Identity | undefined;

/** Storage keeps the private seed; the identity holds only its public key. */
export function getOrCreateRoostDeviceIdentity(overrideSeed?: Uint8Array): Identity {
  if (overrideSeed) return Identity.fromLegacySeed(overrideSeed);
  if (cachedDeviceIdentity) return cachedDeviceIdentity;
  try {
    const stored = globalThis.localStorage?.getItem(ROOST_DEVICE_IDENTITY_STORAGE_KEY);
    if (stored && HEX_64.test(stored)) {
      cachedDeviceIdentity = Identity.fromLegacySeed(unhex(stored));
      return cachedDeviceIdentity;
    }
  } catch {}
  const seed = globalThis.crypto.getRandomValues(new Uint8Array(32));
  try {
    globalThis.localStorage?.setItem(ROOST_DEVICE_IDENTITY_STORAGE_KEY, hex(seed));
  } catch {}
  cachedDeviceIdentity = Identity.fromLegacySeed(seed);
  return cachedDeviceIdentity;
}

export function resetRoostDeviceIdentityCacheForTests(): void {
  cachedDeviceIdentity = undefined;
}

export async function computeRemoteId(
  bucketId: string,
  physicalStreamId: string
): Promise<Uint8Array> {
  const input = encoder.encode(`lody-streams-explicit-v1\0${bucketId}\0${physicalStreamId}`);
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const digest = await subtle.digest('SHA-256', input);
    return new Uint8Array(digest, 0, 16);
  }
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

export type DatabaseLease = Database & { release(): Promise<void> };

export type OpenedLocalReplica = {
  readonly lease: DatabaseLease;
  readonly stream: Stream;
  readonly history: LodyHistory;
  readonly explicitSync: ExplicitSync;
  readonly scope: WorkScope;
  readonly bucketId: string;
  readonly encrypted: boolean;
  readonly localOwnerHex: string;
  readonly remoteId: Uint8Array;
  readonly physicalStreamId: string;
};

const databases = new Map<string, { refs: number; ready: Promise<Database> }>();
const closingDatabases = new Map<string, Promise<void>>();

export async function acquireDatabase(name: string): Promise<DatabaseLease> {
  for (;;) {
    let entry = databases.get(name);
    if (!entry) {
      const pendingClose = closingDatabases.get(name);
      entry = {
        refs: 0,
        ready: (async () => {
          await pendingClose?.catch(() => undefined);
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
    if (database.storage.closed) {
      acquired.refs -= 1;
      if (databases.get(name) === acquired) databases.delete(name);
      continue;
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
          try {
            await database.store.close();
          } finally {
            await database.storage.close();
          }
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
}

export type BackwardReplicaState = {
  readonly version: typeof ROOST_STREAM_PROGRESS_VERSION;
  readonly streamUrl: string;
  readonly initialized: boolean;
  readonly reachedStart: boolean;
  readonly beforeOffset?: string;
};

export async function readIndexJson<T>(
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

async function casIndexValue(
  stream: Stream,
  table: string,
  key: Uint8Array,
  nextValue: Uint8Array | null,
  throwOnFailure: boolean
): Promise<void> {
  const keyHex = hex(key);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const rows = await stream.scanIndex(table, key, 1);
    const existing = rows[0] && hex(rows[0].key) === keyHex ? rows[0].value : null;
    if (nextValue === null && existing === null) return;
    const committed = await stream.compareAndWriteIndex(
      [{ table, key, value: existing }],
      [{ table, key, value: nextValue }]
    );
    if (committed) return;
  }
  if (throwOnFailure) {
    throw new Error(`Failed to persist Roost replica index state (${table})`);
  }
}

export const deleteIndexKey = (stream: Stream, table: string, key: Uint8Array): Promise<void> =>
  casIndexValue(stream, table, key, null, false);

export const writeIndexJson = (
  stream: Stream,
  table: string,
  key: Uint8Array,
  value: unknown
): Promise<void> => casIndexValue(stream, table, key, encoder.encode(JSON.stringify(value)), true);

function decodeBackwardState(value: unknown, expectedStreamUrl: string): BackwardReplicaState {
  const empty: BackwardReplicaState = {
    version: ROOST_STREAM_PROGRESS_VERSION,
    streamUrl: expectedStreamUrl,
    initialized: false,
    reachedStart: false,
  };
  if (!value || typeof value !== 'object') return empty;
  const row = value as Partial<BackwardReplicaState>;
  if (
    row.version !== ROOST_STREAM_PROGRESS_VERSION ||
    row.streamUrl !== expectedStreamUrl ||
    typeof row.initialized !== 'boolean' ||
    typeof row.reachedStart !== 'boolean'
  ) {
    return empty;
  }
  return {
    version: ROOST_STREAM_PROGRESS_VERSION,
    streamUrl: expectedStreamUrl,
    initialized: row.initialized,
    reachedStart: row.reachedStart,
    ...(typeof row.beforeOffset === 'string' && row.beforeOffset.length
      ? { beforeOffset: row.beforeOffset }
      : {}),
  };
}

/**
 * How a new leader must read this stream. `recovering`: a stored row predates wire v2, so read
 * the whole stream forward once more. The backward row stays outdated until that finished, so
 * a recovery that was cut short is still known and continues from its new cursor.
 */
export async function readDownloadRecovery(
  local: OpenedLocalReplica,
  streamUrl: string
): Promise<{ readonly recovering: boolean; readonly streamExisted: boolean }> {
  const [cursorRow, backwardRow] = await Promise.all([
    readIndexJson<unknown>(local.stream, EXPLICIT_CURSOR_TABLE, local.remoteId),
    readIndexJson<unknown>(local.stream, BACKWARD_STATE_TABLE, local.remoteId),
  ]);
  return {
    recovering:
      isOutdatedRoostDownloadState(cursorRow) || isOutdatedRoostDownloadState(backwardRow),
    streamExisted: outdatedRoostCursorSawStream(cursorRow, streamUrl),
  };
}

export async function readBackwardState(
  local: OpenedLocalReplica,
  streamUrl: string
): Promise<BackwardReplicaState> {
  const raw = await readIndexJson<BackwardReplicaState>(
    local.stream,
    BACKWARD_STATE_TABLE,
    local.remoteId
  );
  return decodeBackwardState(raw, streamUrl);
}

export async function readCurrentBackwardState(
  local: OpenedLocalReplica,
  currentStreamUrl: string | undefined
): Promise<BackwardReplicaState | undefined> {
  if (currentStreamUrl) return readBackwardState(local, currentStreamUrl);
  const raw = await readIndexJson<BackwardReplicaState>(
    local.stream,
    BACKWARD_STATE_TABLE,
    local.remoteId
  );
  if (!raw || raw.version !== ROOST_STREAM_PROGRESS_VERSION || typeof raw.streamUrl !== 'string')
    return undefined;
  return decodeBackwardState(raw, raw.streamUrl);
}

export const saveBackwardState = (
  local: OpenedLocalReplica,
  next: BackwardReplicaState
): Promise<void> => writeIndexJson(local.stream, BACKWARD_STATE_TABLE, local.remoteId, next);

export async function hasSameTurnSequenceGaps(local: OpenedLocalReplica): Promise<boolean> {
  const pending = await local.stream.pendingTurns(undefined, 256);
  if (!pending.length) return false;
  const missing = await local.stream.missingDependencies(pending);
  return missing.some((dep) => dep.sequences.length > 0);
}

export type PendingUploadTracker = {
  markPending(): void;
  reset(): void;
  clearForTurnIds(local: OpenedLocalReplica, turnIds: readonly Uint8Array[]): Promise<void>;
  isTurnConfirmedOnCloud(
    local: OpenedLocalReplica,
    businessId: string,
    turnId: Uint8Array
  ): Promise<boolean>;
};

export function createPendingUploadTracker(): PendingUploadTracker {
  let hasPending: boolean | undefined;
  let mutationSeq = 0;
  const emptyKey = new Uint8Array();

  return {
    markPending() {
      mutationSeq += 1;
      hasPending = true;
    },
    reset() {
      mutationSeq += 1;
      hasPending = undefined;
    },
    async clearForTurnIds(local, turnIds) {
      if (turnIds.length === 0 || hasPending === false) return;
      if (hasPending === undefined) {
        const probeSeq = mutationSeq;
        const probe = await local.stream
          .scanIndex(LOCAL_UPLOAD_PENDING_TABLE, emptyKey, 1)
          .catch(() => undefined);
        if (probe && probe.length === 0) {
          if (mutationSeq === probeSeq) hasPending = false;
          return;
        }
        hasPending = true;
      }
      const seen = new Set<string>();
      let deletedAny = false;
      for (const turnId of turnIds) {
        const turnHex = hex(turnId);
        if (seen.has(turnHex)) continue;
        seen.add(turnHex);
        const snap = await local.stream.readTurn(turnId).catch(() => undefined);
        if (!snap || snap.kind !== 'found') continue;
        const envelope = toApplicationJson(snap.turn.content);
        if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) continue;
        const meta = (envelope as Record<string, unknown>).lodyHistory;
        if (!meta || typeof meta !== 'object' || Array.isArray(meta)) continue;
        const businessId = (meta as Record<string, unknown>).businessId;
        if (typeof businessId !== 'string' || !businessId.length) continue;
        const key = encoder.encode(businessId);
        const existing = await readIndexJson<{ readonly turnIdHex?: string }>(
          local.stream,
          LOCAL_UPLOAD_PENDING_TABLE,
          key
        ).catch(() => undefined);
        if (!existing) continue;
        if (existing.turnIdHex === undefined || existing.turnIdHex === turnHex) {
          await deleteIndexKey(local.stream, LOCAL_UPLOAD_PENDING_TABLE, key).catch(() => {});
          deletedAny = true;
        }
      }
      if (deletedAny) {
        const remainingSeq = mutationSeq;
        const remaining = await local.stream
          .scanIndex(LOCAL_UPLOAD_PENDING_TABLE, emptyKey, 1)
          .catch(() => undefined);
        if (remaining && remaining.length === 0 && mutationSeq === remainingSeq) {
          hasPending = false;
        }
      }
    },
    async isTurnConfirmedOnCloud(local, businessId, turnId) {
      const record = await readIndexJson<{ readonly turnIdHex?: string }>(
        local.stream,
        LOCAL_UPLOAD_PENDING_TABLE,
        encoder.encode(businessId)
      );
      if (!record) return true;
      return record.turnIdHex !== undefined && record.turnIdHex !== hex(turnId);
    },
  };
}
