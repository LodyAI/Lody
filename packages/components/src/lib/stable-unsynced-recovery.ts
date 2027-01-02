import { z } from 'zod';
import {
  SESSION_INPUT_DATABASE,
  isDeliverableStoredSessionInput,
  type StoredSessionInput,
} from './session-input-storage';
import { legacyRecordSchema } from './app-server-input-owner';
import { roostReplicaDbName } from './roost-replica/storage';

export type StableRecoverySource = 'loro' | 'roost' | 'pending_input';
export type StableRecoverySyncState =
  | 'unsynced'
  | 'uncertain_execution'
  | 'may_auto_send'
  | 'unknown';
export type PendingInputOwnerMode = 'cloud_hybrid' | 'local_canonical' | 'unknown';
export type StableSourceStatus = 'absent' | 'clean' | 'found' | 'skipped_encrypted' | 'error';

export interface StableUnsyncedItem {
  readonly source: StableRecoverySource;
  readonly sessionId: string;
  readonly sessionTitle?: string;
  readonly entryId: string;
  readonly role?: string;
  readonly timestampMs?: number;
  readonly text: string;
  readonly syncState: StableRecoverySyncState;
}

export interface StableSourceWarning {
  readonly code: string;
  readonly sessionId?: string;
  readonly detail: string;
}

export interface StableSourceError {
  readonly code: string;
  readonly detail: string;
}

export interface StableSourceResult {
  readonly status: StableSourceStatus;
  readonly items: readonly StableUnsyncedItem[];
  readonly skippedOtherAccount: number;
  readonly skippedUnverifiedAccount: number;
  readonly warnings: readonly StableSourceWarning[];
  readonly error?: StableSourceError;
}

export interface StableUnsyncedServerReport {
  readonly workspaceId: string;
  readonly accountId: string;
  readonly sources: {
    readonly loro: StableSourceResult;
    readonly roost: StableSourceResult;
  };
}

export interface StableMergedSourceError {
  readonly source: StableRecoverySource;
  readonly code: string;
  readonly detail: string;
}

export interface StableUnsyncedScanResult {
  readonly workspaceId: string;
  readonly accountId: string;
  readonly skippedEncrypted: boolean;
  readonly items: readonly StableUnsyncedItem[];
  readonly sourceErrors: readonly StableMergedSourceError[];
  readonly warnings: readonly (StableSourceWarning & { readonly source: StableRecoverySource })[];
  readonly skippedOtherAccount: number;
  readonly skippedUnverifiedAccount: number;
  readonly shouldShow: boolean;
}

const INPUTS_STORE = 'inputs';
const SCOPE_INDEX = 'scope';
const DISMISSED_STORAGE_PREFIX = 'lody:stable-unsynced-dismissed:v1:';
const ROOST_SPACE_PREFIX = 'roost-ts-v1:';
const COVERAGE_SPACE = 'rsync_cov';
const COVERAGE_KEY_TAG = 0x01;
const CLOSED_KEY_TAG = 0x02;
const APP_MARKER_GENERATION_FRAGMENT = Uint8Array.of(0, 1);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const idbReq = <T>(req: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });

const looseEntryItemSchema = z.object({
  type: z.string().optional(),
  text: z.string().optional(),
});

const looseInputRowSchema = z.object({
  version: z.union([z.literal(1), z.literal(2)]).optional(),
  accountId: z.string().min(1),
  workspaceId: z.union([
    z.string().min(1),
    z.tuple([z.string().min(1), z.union([z.literal(2), z.literal('edit')])]),
  ]),
  id: z.string().min(1),
  sequence: z.number().int().positive().optional(),
  state: z.enum(['queued', 'unknown', 'confirmed', 'failed']),
  canceled: z.boolean().optional(),
  deliveryStarted: z.boolean().optional(),
  send: z.object({
    sessionId: z.string().min(1),
    workspaceId: z.string().min(1),
    entry: z.object({
      id: z.string().min(1).optional(),
      role: z.string().optional(),
      userId: z.string().min(1).optional(),
      timestamp: z.union([z.number().finite(), z.string()]).optional(),
      createdAt: z.union([z.number().finite(), z.string()]).optional(),
      content: z.string().optional(),
      items: z.array(looseEntryItemSchema).optional(),
    }),
  }),
});

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return raw;
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return undefined;
}

export function extractRecoveryText(entry: {
  readonly content?: unknown;
  readonly items?: readonly { readonly type?: string; readonly text?: string }[];
}): string {
  if (Array.isArray(entry.items)) {
    const parts: string[] = [];
    for (const item of entry.items) {
      if (item && typeof item.text === 'string' && item.text.length > 0) {
        parts.push(item.text);
      }
    }
    if (parts.length > 0) return parts.join('\n');
  }
  if (typeof entry.content === 'string') return entry.content;
  return '';
}

function emptySource(status: StableSourceStatus): StableSourceResult {
  return {
    status,
    items: [],
    skippedOtherAccount: 0,
    skippedUnverifiedAccount: 0,
    warnings: [],
  };
}

function errorSource(code: string, detail: string): StableSourceResult {
  return {
    status: 'error',
    items: [],
    skippedOtherAccount: 0,
    skippedUnverifiedAccount: 0,
    warnings: [],
    error: { code, detail },
  };
}

async function checkDatabaseExists(
  factory: IDBFactory,
  name: string
): Promise<'exists' | 'absent' | 'unknown'> {
  if (typeof factory.databases !== 'function') {
    return 'unknown';
  }
  try {
    const list = await factory.databases();
    return list.some((entry) => entry.name === name) ? 'exists' : 'absent';
  } catch {
    return 'unknown';
  }
}

async function openExistingReadOnlyDb(
  factory: IDBFactory,
  name: string
): Promise<IDBDatabase | null> {
  const existence = await checkDatabaseExists(factory, name);
  if (existence === 'absent') return null;
  if (existence === 'unknown') {
    throw new Error('indexeddb_databases_unavailable');
  }
  return new Promise<IDBDatabase | null>((resolve, reject) => {
    let didNotExist = false;
    let settled = false;
    const req = factory.open(name);
    req.onupgradeneeded = () => {
      // Never create or migrate a database during a read-only recovery scan.
      didNotExist = true;
      try {
        req.transaction?.abort();
      } catch {
        // Ignore abort errors on already-aborted transactions.
      }
    };
    req.onerror = () => {
      if (settled) return;
      settled = true;
      if (didNotExist) {
        resolve(null);
        return;
      }
      reject(req.error ?? new Error('indexeddb_open_failed'));
    };
    req.onblocked = () => {
      if (settled) return;
      settled = true;
      reject(new Error('indexeddb_blocked'));
    };
    req.onsuccess = () => {
      const db = req.result;
      if (settled || didNotExist) {
        try {
          db.close();
        } catch {
          // Ignore close errors.
        }
        if (!settled) {
          settled = true;
          resolve(null);
        }
        return;
      }
      settled = true;
      resolve(db);
    };
  });
}

function unpackWorkspaceId(raw: string | readonly [string, 2 | 'edit']): string {
  return Array.isArray(raw) ? raw[0] : (raw as string);
}

/**
 * Strictly read-only inspection of the plaintext `lody-session-inputs-v1`
 * IndexedDB database. Never creates, migrates, writes, or deletes rows, and
 * never opens encrypted `lody-session-inputs-v1:<instance>` databases.
 */
export async function readStablePendingInputsReadOnly(options: {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly idbFactory?: IDBFactory;
  readonly ownerMode?: PendingInputOwnerMode;
}): Promise<StableSourceResult> {
  const { accountId, workspaceId, ownerMode = 'unknown' } = options;
  if (!accountId.trim() || !workspaceId.trim()) {
    return emptySource('absent');
  }
  const factory = options.idbFactory ?? (typeof indexedDB !== 'undefined' ? indexedDB : undefined);
  if (!factory) {
    return emptySource('absent');
  }

  let db: IDBDatabase | null;
  try {
    db = await openExistingReadOnlyDb(factory, SESSION_INPUT_DATABASE);
  } catch (error) {
    const code =
      error instanceof Error && error.message === 'indexeddb_databases_unavailable'
        ? 'unavailable'
        : 'unreadable';
    return errorSource(code, error instanceof Error ? error.message : 'Could not open IndexedDB');
  }
  if (!db) return emptySource('absent');

  try {
    if (!db.objectStoreNames.contains(INPUTS_STORE)) {
      return errorSource('corrupt', 'Missing inputs object store');
    }
    const tx = db.transaction([INPUTS_STORE], 'readonly');
    const store = tx.objectStore(INPUTS_STORE);
    if (!store.indexNames.contains(SCOPE_INDEX)) {
      return errorSource('corrupt', 'Missing scope index');
    }
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('Read transaction aborted'));
      tx.onerror = () => {};
    });
    const index = store.index(SCOPE_INDEX);
    const scopes: IDBValidKey[] = [
      [accountId, workspaceId],
      [accountId, [workspaceId, 2]],
      [accountId, [workspaceId, 'edit']],
    ];
    const batches = await Promise.all(scopes.map((key) => idbReq<unknown[]>(index.getAll(key))));
    await done;

    const rawRows = batches.flat();
    if (rawRows.length === 0) return emptySource('clean');

    const seenIds = new Set<string>();
    const items: (StableUnsyncedItem & { readonly seq: number })[] = [];
    const warnings: StableSourceWarning[] = [];
    let skippedOtherAccount = 0;
    let skippedUnverifiedAccount = 0;

    for (const raw of rawRows) {
      const parsed = looseInputRowSchema.safeParse(raw);
      if (!parsed.success) {
        const meta =
          raw && typeof raw === 'object' ? (raw as { id?: unknown; send?: unknown }) : undefined;
        const sid =
          meta?.send && typeof meta.send === 'object'
            ? (meta.send as { sessionId?: unknown }).sessionId
            : undefined;
        warnings.push({
          code: 'corrupt_row',
          ...(typeof sid === 'string' ? { sessionId: sid } : {}),
          detail: 'Invalid stored input record skipped',
        });
        continue;
      }
      const row = parsed.data;
      const unpackedWs = unpackWorkspaceId(row.workspaceId);
      if (unpackedWs !== workspaceId || row.send.workspaceId !== workspaceId) {
        continue;
      }
      if (row.accountId !== accountId) {
        skippedOtherAccount += 1;
        continue;
      }
      if (row.send.entry.userId === undefined) {
        skippedUnverifiedAccount += 1;
        continue;
      }
      if (row.send.entry.userId !== accountId) {
        skippedOtherAccount += 1;
        continue;
      }
      if (row.state === 'confirmed' || row.canceled === true) {
        continue;
      }
      if (seenIds.has(row.id)) {
        warnings.push({
          code: 'duplicate_row',
          sessionId: row.send.sessionId,
          detail: `Duplicate input id ${row.id}`,
        });
        continue;
      }
      seenIds.add(row.id);

      let syncState: StableRecoverySyncState;
      if (row.state === 'unknown' || row.deliveryStarted === true) {
        syncState = 'uncertain_execution';
      } else if (row.state === 'queued') {
        const isV1Scope = !Array.isArray(row.workspaceId);
        // Mirror `drainLegacySessionInputs` (`app-server-input-owner.ts`):
        // it scans `[accountId, workspaceId]` with `legacyRecordSchema` and
        // hydrates `queued && !deliveryStarted` rows with `markAttempted: false`
        // before calling `resume()`, so Next takes them over and auto-delivers them.
        const takenByLegacyDrain = isV1Scope && legacyRecordSchema.safeParse(raw).success;
        if (takenByLegacyDrain) {
          continue;
        }
        // Mirror `createSessionInputStorage` + `createAcceptedSessionInputs`:
        // in plaintext cloud hybrid mode, Next's active `legacyOwner` scans both
        // `[accountId, workspaceId]` and `[accountId, [workspaceId, 2]]` for
        // deliverable (`!queueReplace || !!owner`) rows and auto-delivers `queued`.
        const deliverableByLegacyOwner = isDeliverableStoredSessionInput(
          raw,
          accountId,
          workspaceId
        );
        if (deliverableByLegacyOwner) {
          if (ownerMode === 'cloud_hybrid') {
            continue;
          }
          syncState = ownerMode === 'local_canonical' ? 'unsynced' : 'may_auto_send';
        } else {
          syncState = 'unsynced';
        }
      } else {
        // `failed && !deliveryStarted`: neither `drainLegacySessionInputs` nor
        // `createAcceptedSessionInputs` auto-retries `failed` rows on resume.
        syncState = 'unsynced';
      }
      const ts =
        parseTimestampMs(row.send.entry.timestamp) ?? parseTimestampMs(row.send.entry.createdAt);
      const entryId = row.send.entry.id ?? row.id;
      const text = extractRecoveryText(row.send.entry);
      items.push({
        source: 'pending_input',
        sessionId: row.send.sessionId,
        entryId,
        ...(row.send.entry.role ? { role: row.send.entry.role } : {}),
        ...(typeof ts === 'number' && Number.isFinite(ts) ? { timestampMs: ts } : {}),
        text,
        syncState,
        seq: row.sequence ?? Number.MAX_SAFE_INTEGER,
      });
    }

    items.sort((a, b) => a.seq - b.seq || a.entryId.localeCompare(b.entryId));
    const projected: StableUnsyncedItem[] = items.map(({ seq: _seq, ...rest }) => rest);
    return {
      status: projected.length > 0 ? 'found' : 'clean',
      items: projected,
      skippedOtherAccount,
      skippedUnverifiedAccount,
      warnings,
    };
  } catch (error) {
    return errorSource(
      'unreadable',
      error instanceof Error ? error.message : 'IndexedDB read error'
    );
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close errors.
    }
  }
}

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u32be(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
}

function parseRoostSpaceStreamId(spaceName: string): string | null {
  if (!spaceName.startsWith(ROOST_SPACE_PREFIX)) return null;
  const afterPrefix = spaceName.slice(ROOST_SPACE_PREFIX.length);
  const lenSep = afterPrefix.indexOf(':');
  if (lenSep <= 0) return null;
  const byteLen = Number(afterPrefix.slice(0, lenSep));
  if (!Number.isSafeInteger(byteLen) || byteLen <= 0) return null;
  const remainder = afterPrefix.slice(lenSep + 1);
  const encoded = encoder.encode(remainder);
  if (encoded.byteLength < byteLen + 1 || encoded[byteLen] !== 0x3a) return null;
  return decoder.decode(encoded.subarray(0, byteLen));
}

function bytesHex(bytes: Uint8Array): string {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
}

async function computeRoostRemoteId(
  bucketId: string,
  physicalStreamId: string
): Promise<Uint8Array> {
  const input = encoder.encode(`lody-streams-explicit-v1\0${bucketId}\0${physicalStreamId}`);
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const digest = await subtle.digest('SHA-256', input);
    return new Uint8Array(digest, 0, 16);
  }
  throw new Error('crypto_subtle_unavailable');
}

/**
 * Strictly read-only inspection of a plaintext browser Roost replica
 * (`lody-roost-replica-v2:<accountId>:<workspaceId>`).
 * Never creates or migrates the database and never opens hashed encrypted DBs.
 */
export async function readStableRoostReplicaReadOnly(options: {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly bucketId?: string;
  readonly idbFactory?: IDBFactory;
}): Promise<StableSourceResult> {
  const { accountId, workspaceId } = options;
  if (!accountId.trim() || !workspaceId.trim()) {
    return emptySource('absent');
  }
  const factory = options.idbFactory ?? (typeof indexedDB !== 'undefined' ? indexedDB : undefined);
  if (!factory) {
    return emptySource('absent');
  }
  const dbName = roostReplicaDbName(
    accountId,
    workspaceId as Parameters<typeof roostReplicaDbName>[1]
  );
  const exists = await checkDatabaseExists(factory, dbName);
  if (exists === 'absent') return emptySource('absent');
  if (exists === 'unknown') {
    return errorSource('unavailable', 'indexedDB.databases() unavailable');
  }

  let storage: import('@loro-dev/roost').IndexedDbStorage | undefined;
  let store: import('@loro-dev/roost').Store | undefined;
  try {
    const [
      { IndexedDbStorage, Store },
      { toApplicationJson },
      { parseLoroSessionHistoryStreamId },
    ] = await Promise.all([
      import('@loro-dev/roost'),
      import('@loro-dev/roost/lody-history'),
      import('@lody/shared'),
    ]);
    storage = await IndexedDbStorage.open(dbName);
    const spaces = await storage.transact(false, function* (tx) {
      return yield* tx.spaceNames(ROOST_SPACE_PREFIX);
    });
    const sessionStreams = new Map<string, string>();
    for (const space of spaces) {
      const streamId = parseRoostSpaceStreamId(space);
      if (!streamId) continue;
      const parsed = parseLoroSessionHistoryStreamId(streamId);
      if (!parsed || parsed.workspaceId !== workspaceId) continue;
      sessionStreams.set(parsed.sessionId, streamId);
    }
    if (sessionStreams.size === 0) return emptySource('clean');

    store = new Store(storage, () => true, {
      clock: () => BigInt(Date.now()),
      randomBytes: () => new Uint8Array(16),
    });

    const items: StableUnsyncedItem[] = [];
    const warnings: StableSourceWarning[] = [];
    let skippedOtherAccount = 0;
    let skippedUnverifiedAccount = 0;

    for (const [sessionId, physicalStreamId] of [...sessionStreams.entries()].sort(([a], [b]) =>
      a.localeCompare(b)
    )) {
      const stream = store.stream(physicalStreamId);
      const localTurnOrder: Uint8Array[] = [];
      const seenTurns = new Set<string>();
      for (let cursor = 0n; ;) {
        const events = await stream.eventsAfter(cursor, 256);
        if (events.length === 0) break;
        for (const record of events) {
          cursor = record.cursor;
          if (record.event.kind !== 'changed' || record.event.origin !== 'local') continue;
          const turnHex = bytesHex(record.event.update.turnId);
          if (seenTurns.has(turnHex)) continue;
          seenTurns.add(turnHex);
          localTurnOrder.push(record.event.update.turnId.slice());
        }
        if (events.length < 256) break;
      }
      if (localTurnOrder.length === 0) continue;

      let scopeBytes: Uint8Array | undefined;
      if (options.bucketId) {
        const remoteId = await computeRoostRemoteId(options.bucketId, physicalStreamId);
        const streamBytes = encoder.encode(physicalStreamId);
        scopeBytes = concatBytes(
          remoteId,
          APP_MARKER_GENERATION_FRAGMENT,
          u32be(streamBytes.length),
          streamBytes
        );
      }

      for (const turnId of localTurnOrder) {
        const snap = await stream.readTurn(turnId);
        if (snap.kind !== 'found') continue;
        let syncState: StableRecoverySyncState = 'unknown';
        if (scopeBytes) {
          const closedKey = concatBytes(Uint8Array.of(CLOSED_KEY_TAG), scopeBytes, turnId);
          const coverageKey = concatBytes(Uint8Array.of(COVERAGE_KEY_TAG), scopeBytes, turnId);
          const { closed, coverage } = await storage.transact(false, function* (tx) {
            const closedRow = yield* tx.get(COVERAGE_SPACE, closedKey);
            const covRow =
              closedRow === undefined ? yield* tx.get(COVERAGE_SPACE, coverageKey) : undefined;
            return { closed: closedRow, coverage: covRow };
          });
          if (closed !== undefined) continue;
          if (coverage !== undefined && coverage.byteLength > 1) {
            try {
              const parsed = JSON.parse(decoder.decode(coverage.subarray(1))) as {
                readonly prefix_len?: unknown;
              };
              if (
                typeof parsed.prefix_len === 'number' &&
                Number.isSafeInteger(parsed.prefix_len) &&
                parsed.prefix_len >= 0 &&
                BigInt(parsed.prefix_len) >= snap.turn.nextSeq
              ) {
                continue;
              }
            } catch {
              warnings.push({
                code: 'corrupt_coverage',
                sessionId,
                detail: 'Could not decode Roost coverage record',
              });
            }
          }
          // Plaintext `lody-roost-replica-v2` is also written by Next itself, so
          // uncovered local turns cannot be guaranteed not to auto-sync.
          syncState = 'may_auto_send';
        }

        const envelope = toApplicationJson(snap.turn.content) as Record<string, unknown> | null;
        if (!envelope || typeof envelope !== 'object') continue;
        const meta = envelope.lodyHistory as Record<string, unknown> | undefined;
        const content = envelope.content as Record<string, unknown> | undefined;
        if (!meta || meta.kind !== 'message' || !content || typeof content !== 'object') continue;
        const userId = typeof content.userId === 'string' ? content.userId : undefined;
        if (!userId) {
          skippedUnverifiedAccount += 1;
          continue;
        }
        if (userId !== accountId) {
          skippedOtherAccount += 1;
          continue;
        }
        const entryId =
          typeof content.id === 'string'
            ? content.id
            : typeof meta.businessId === 'string'
              ? meta.businessId
              : bytesHex(turnId);
        const text = extractRecoveryText({
          content: content.content,
          items: Array.isArray(content.items)
            ? (content.items as { type?: string; text?: string }[])
            : undefined,
        });
        const ts = parseTimestampMs(content.timestamp) ?? parseTimestampMs(content.createdAt);
        if (!text.trim()) continue;
        items.push({
          source: 'roost',
          sessionId,
          entryId,
          ...(typeof content.role === 'string' ? { role: content.role } : {}),
          ...(ts !== undefined && Number.isFinite(ts) ? { timestampMs: ts } : {}),
          text,
          syncState,
        });
      }
    }

    return {
      status: items.length > 0 ? 'found' : 'clean',
      items,
      skippedOtherAccount,
      skippedUnverifiedAccount,
      warnings,
    };
  } catch (error) {
    return errorSource(
      'unreadable',
      error instanceof Error ? error.message : 'Roost IndexedDB read error'
    );
  } finally {
    if (store) await store.close().catch(() => {});
    if (storage) await storage.close().catch(() => {});
  }
}

export function mergeStableUnsyncedSources(
  server: StableUnsyncedServerReport,
  pendingInputs: StableSourceResult,
  roostReplica?: StableSourceResult
): StableUnsyncedScanResult {
  const skippedEncrypted =
    server.sources.loro.status === 'skipped_encrypted' ||
    server.sources.roost.status === 'skipped_encrypted';
  if (skippedEncrypted) {
    return {
      workspaceId: server.workspaceId,
      accountId: server.accountId,
      skippedEncrypted: true,
      items: [],
      sourceErrors: [],
      warnings: [],
      skippedOtherAccount: 0,
      skippedUnverifiedAccount: 0,
      shouldShow: false,
    };
  }

  const allSourcesAbsent =
    server.sources.loro.status === 'absent' && server.sources.roost.status === 'absent';
  if (allSourcesAbsent) {
    return {
      workspaceId: server.workspaceId,
      accountId: server.accountId,
      skippedEncrypted: false,
      items: [],
      sourceErrors: [],
      warnings: [],
      skippedOtherAccount: 0,
      skippedUnverifiedAccount: 0,
      shouldShow: false,
    };
  }

  const allSources: readonly (readonly [StableRecoverySource, StableSourceResult])[] = [
    ['loro', server.sources.loro],
    ['roost', server.sources.roost],
    ...(roostReplica ? ([['roost', roostReplica]] as const) : []),
    ['pending_input', pendingInputs],
  ];

  const items: StableUnsyncedItem[] = [];
  const seenKeys = new Set<string>();
  const sourceErrors: StableMergedSourceError[] = [];
  const warnings: (StableSourceWarning & { readonly source: StableRecoverySource })[] = [];
  let skippedOtherAccount = 0;
  let skippedUnverifiedAccount = 0;

  for (const [source, result] of allSources) {
    skippedOtherAccount += result.skippedOtherAccount;
    skippedUnverifiedAccount += result.skippedUnverifiedAccount;
    if (result.error) {
      sourceErrors.push({ source, code: result.error.code, detail: result.error.detail });
    }
    for (const warning of result.warnings) {
      warnings.push({ ...warning, source });
    }
    for (const item of result.items) {
      const key = `${item.source}:${item.sessionId}:${item.entryId}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      items.push(item);
    }
  }

  items.sort((a, b) => (b.timestampMs ?? 0) - (a.timestampMs ?? 0));
  return {
    workspaceId: server.workspaceId,
    accountId: server.accountId,
    skippedEncrypted: false,
    items,
    sourceErrors,
    warnings,
    skippedOtherAccount,
    skippedUnverifiedAccount,
    shouldShow: items.length > 0,
  };
}

export function computeRecoveryFingerprint(result: StableUnsyncedScanResult): string {
  const itemKeys = result.items
    .map((item) => `${item.source}:${item.sessionId}:${item.entryId}:${item.syncState}`)
    .sort();
  const errorKeys = result.sourceErrors
    .map((err) => `${err.source}:${err.code}:${err.detail}`)
    .sort();
  return JSON.stringify({ items: itemKeys, errors: errorKeys });
}

export function readDismissedRecoveryFingerprint(
  accountId: string,
  workspaceId: string
): string | null {
  try {
    return (
      globalThis.localStorage?.getItem(`${DISMISSED_STORAGE_PREFIX}${accountId}:${workspaceId}`) ??
      null
    );
  } catch {
    return null;
  }
}

export function writeDismissedRecoveryFingerprint(
  accountId: string,
  workspaceId: string,
  fingerprint: string
): void {
  try {
    globalThis.localStorage?.setItem(
      `${DISMISSED_STORAGE_PREFIX}${accountId}:${workspaceId}`,
      fingerprint
    );
  } catch {
    // Ignore storage quota/disabled errors.
  }
}

export function formatRecoveryItemsAsText(items: readonly StableUnsyncedItem[]): string {
  return items
    .map((item) => {
      const title = item.sessionTitle ? `${item.sessionTitle} (${item.sessionId})` : item.sessionId;
      const time = item.timestampMs ? new Date(item.timestampMs).toISOString() : 'unknown time';
      return `[${item.source} | ${item.syncState}] ${title} @ ${time}\n${item.text}`;
    })
    .join('\n\n---\n\n');
}

export function buildRecoveryExportJson(result: StableUnsyncedScanResult): string {
  return JSON.stringify(
    {
      workspaceId: result.workspaceId,
      accountId: result.accountId,
      items: result.items,
      sourceErrors: result.sourceErrors,
      warnings: result.warnings,
    },
    null,
    2
  );
}

export type { StoredSessionInput };
