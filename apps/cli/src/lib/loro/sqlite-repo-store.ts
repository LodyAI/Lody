import { isLoroSessionBusy } from '@/session/session-execution';
import type { MetaPeerPool } from '@lody/shared/meta-peer-lease';
import { lstatSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { CursorReason } from '@lody/shared/streams-attribution';
import {
  LegacyConfirmationUnavailableError,
  legacyConfirmedVersions,
} from '@lody/shared/native-legacy-backlog';
import { createHash, randomUUID } from 'node:crypto';
import { createAliasedIncompleteRecoveryStore } from '@lody/shared/workspace-streams-persistence';
import fs from 'fs/promises';
import Database from 'better-sqlite3';
import { z } from 'zod';
import path from 'path';
import { type JsonObject, type RemoteCursor, type RemoteCursorStore } from '@loro-dev/streams-crdt';
import {
  getLoroStreamsRemoteCursorUrlAliases,
  getLoroStreamIdForDocId,
  getSessionRoomId,
  type SessionId,
  createLoroStreamUrl,
  LORO_STREAMS_BUCKET_ID,
  type WorkspaceId,
} from '@lody/shared';
import { SqliteRepoStore } from 'loro-repo/storage/sqlite';
import { getLoroRepoStorageBaseDir } from '@lody/shared/node/installation-profile';
import { LoroDoc } from 'loro-crdt';
import { sqliteLockReporterLegacy } from './sqlite-lock-diagnostics';

export { getLoroRepoStorageBaseDir };

export const getLoroRepoSqliteDbPath = (workspaceId: WorkspaceId): string =>
  path.join(getLoroRepoStorageBaseDir(workspaceId), 'repo.sqlite3');

// sqliteStore.cursorStore keys cursors by exact stream URL. Keep this wrapper
// because direct/proxy Loro Streams gateway URLs address the same stream but
// produce different cursor keys; rejected: using the raw store would make
// gateway flips lose checkpoints or leave stale invalidated checkpoints behind.
// This is URL-key compatibility only, not migration of pre-SQLite JSON cursors.
// The daemon writes LoroDoc cursors; commands may read covered seeds. Meta
// and named Flock cursors are replica-bound checkpoints owned by
// `SqliteRepoStore` itself, including URL alias resolution.
export class AliasedRemoteCursorStore<
  TVersion extends JsonObject = JsonObject,
> implements RemoteCursorStore<TVersion> {
  constructor(private readonly primary: RemoteCursorStore<TVersion>) {}

  async load(streamUrl: string): Promise<RemoteCursor<TVersion> | null> {
    const cursor = await this.primary.load(streamUrl);
    if (cursor) {
      return cursor;
    }

    for (const alias of getLoroStreamsRemoteCursorUrlAliases(streamUrl)) {
      const aliasCursor = await this.primary.load(alias);
      if (aliasCursor) {
        return { ...aliasCursor, streamUrl };
      }
    }

    return null;
  }

  async save(cursor: RemoteCursor<TVersion>): Promise<void> {
    await this.primary.save(cursor);
  }

  async delete(streamUrl: string): Promise<void> {
    await this.deleteFromPrimary(streamUrl);
    await Promise.all(
      getLoroStreamsRemoteCursorUrlAliases(streamUrl).map((alias) => this.deleteFromPrimary(alias))
    );
  }

  private async deleteFromPrimary(streamUrl: string): Promise<void> {
    await this.primary.delete?.(streamUrl);
  }
}

const checkpointRow = z.object({ generation: z.string().min(1), cursors: z.string() });
const remoteCursor = z.object({
  streamUrl: z.string().url(),
  nextOffset: z
    .string()
    .min(1)
    .refine((offset) => offset !== '-1'),
  serverLowerBoundVersion: z.record(z.string(), z.json()),
  updatedAtMs: z.number(),
});

/**
 * Read-only compatibility with the pinned Repo SQLite checkpoint format.
 * Local row writes and replica acquisition can create a generation, but no cursor.
 * Remote cursor saves follow the matching replica's durable receive barrier.
 */
export function hasPersistedCatalogRemoteState(
  dbPath: string,
  flockDocId: string | undefined
): boolean {
  const database = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 0 });
  try {
    const resourceKey = flockDocId === undefined ? 'meta' : `flock:${flockDocId}`;
    const row = checkpointRow.safeParse(
      database
        .prepare('SELECT generation, cursors FROM replica_checkpoints WHERE resource_key = ?')
        .get(resourceKey)
    );
    if (!row.success) return false;
    let cursors: unknown;
    try {
      cursors = JSON.parse(row.data.cursors);
    } catch {
      return false;
    }
    return (
      Array.isArray(cursors) && cursors.some((cursor) => remoteCursor.safeParse(cursor).success)
    );
  } finally {
    database.close();
  }
}

export type CliSqliteRepoStore = {
  workspaceId: WorkspaceId;
  sqliteStore: SqliteRepoStore;
  storageAdapter: SqliteRepoStore['storage'];
  /**
   * LoroDoc room cursors shared by every process opening this file; see
   * `AliasedRemoteCursorStore`. Only the daemon may write them — use
   * `createDocumentRemoteCursorStore`, never this field directly.
   */
  sharedDocumentRemoteCursorStore: RemoteCursorStore;
  dbPath: string;
  baseDir: string;
};

const getSqliteRepoDatabase = (store: CliSqliteRepoStore): Database.Database =>
  (store.sqliteStore as unknown as { readonly db: Database.Database }).db;

const findDocumentRemoteCursorUrls = (
  database: Database.Database,
  workspaceId: WorkspaceId,
  docId: string,
  bucketId = LORO_STREAMS_BUCKET_ID
): string[] => {
  const pathname = new URL(
    createLoroStreamUrl({
      bucketId,
      baseUrl: 'https://cursor-mapping.invalid',
      streamId: getLoroStreamIdForDocId(workspaceId, docId),
    })
  ).pathname;
  const rows = database
    .prepare('SELECT stream_url FROM remote_cursors WHERE stream_url LIKE ?')
    .all('%' + pathname) as Array<{ stream_url: string }>;
  return rows
    .filter(({ stream_url }) => {
      try {
        return new URL(stream_url).pathname === pathname;
      } catch {
        return false;
      }
    })
    .map(({ stream_url }) => stream_url);
};

/** Every gateway origin this replica recorded a cursor under for `bucketId`. */
const bucketCursorOrigins = (store: CliSqliteRepoStore, bucketId: string): string[] => {
  const marker = `/ds/${encodeURIComponent(bucketId)}/`;
  const rows = getSqliteRepoDatabase(store)
    .prepare('SELECT stream_url FROM remote_cursors WHERE stream_url LIKE ?')
    .all(`%${marker}%`) as Array<{ stream_url: string }>;
  const origins = new Set<string>();
  for (const { stream_url } of rows)
    try {
      origins.add(new URL(stream_url).origin);
    } catch {}
  return [...origins];
};

/**
 * The one content bucket this replica recorded cursors under for its workspace's
 * streams, other than the plaintext bucket; none when it recorded none or several.
 */
const recordedEncryptedBucket = (store: CliSqliteRepoStore): string | undefined => {
  const streamPrefix = encodeURIComponent(`${store.workspaceId}:`);
  const rows = getSqliteRepoDatabase(store)
    .prepare('SELECT stream_url FROM remote_cursors WHERE stream_url LIKE ?')
    .all(`%/ds/%/${streamPrefix}%`) as Array<{ stream_url: string }>;
  const buckets = new Set<string>();
  for (const { stream_url } of rows)
    try {
      const parts = new URL(stream_url).pathname.split('/');
      if (parts.at(-3) === 'ds' && parts.at(-1)?.startsWith(streamPrefix))
        buckets.add(decodeURIComponent(parts.at(-2)!));
    } catch {}
  buckets.delete(LORO_STREAMS_BUCKET_ID);
  return buckets.size === 1 ? [...buckets][0] : undefined;
};

/**
 * What this encrypted replica's remote confirmed, room by room
 * (`legacyConfirmedVersions`). The bucket is read at each lookup: the live
 * token's, or before the first token the one this replica's cursors recorded.
 */
export const cliLegacyConfirmedVersions = (
  store: CliSqliteRepoStore,
  liveBucketId: () => string | undefined
) => {
  const bucketId = () => liveBucketId() ?? recordedEncryptedBucket(store);
  const requireBucket = () => {
    const id = bucketId();
    if (!id) throw new LegacyConfirmationUnavailableError();
    return id;
  };
  return legacyConfirmedVersions({
    workspaceId: store.workspaceId,
    bucketId,
    storage: store.storageAdapter,
    docCursors: store.sharedDocumentRemoteCursorStore,
    docStreamUrls: async (docId) =>
      findDocumentRemoteCursorUrls(
        getSqliteRepoDatabase(store),
        store.workspaceId,
        docId,
        requireBucket()
      ),
    gatewayOrigins: () => bucketCursorOrigins(store, requireBucket()),
  });
};

const initializeNewSqliteAutoVacuum = async (dbPath: string): Promise<void> => {
  try {
    await fs.access(dbPath);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
  }

  let database: Database.Database | null = null;
  try {
    database = new Database(dbPath, { timeout: 5_000 });
    const pageCount = Number(database.pragma('page_count', { simple: true }) ?? 0);
    if (pageCount === 0) {
      database.pragma('auto_vacuum = INCREMENTAL');
      database.pragma('journal_mode = WAL');
    }
  } catch {
  } finally {
    database?.close();
  }
};

// Short-lived commands share a private disposable pool outside the workspace,
// its SQLite backups and migration paths. Never store Meta keys or values here.
// A committed DELETE is the grant. A crash afterwards only loses the ID.
export function cliMetaPeers(dbPath: string, temp = tmpdir()): MetaPeerPool {
  const scope = createHash('sha256').update(path.resolve(dbPath)).digest('hex');
  function access<T>(work: (db: Database.Database) => T): T {
    const uid = process.getuid?.();
    const dir = path.join(temp, 'lody-meta-peers-v1-' + (uid ?? 'user'));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || (uid !== undefined && (stat.uid !== uid || stat.mode & 0o077)))
      throw new Error('Unsafe Meta peer pool directory');
    const db = new Database(path.join(dir, 'pool.sqlite3'), { timeout: 0 });
    try {
      db.pragma('synchronous = EXTRA');
      db.exec('CREATE TABLE IF NOT EXISTS idle (scope TEXT, peer TEXT PRIMARY KEY, digest TEXT)');
      return db.transaction(() => work(db)).immediate();
    } finally {
      db.close();
    }
  }
  return {
    take: () =>
      access((db) => {
        const row = db
          .prepare('SELECT peer, digest FROM idle WHERE scope = ? ORDER BY rowid DESC LIMIT 1')
          .get(scope) as { peer: string; digest: string } | undefined;
        if (row) db.prepare('DELETE FROM idle WHERE peer = ?').run(row.peer);
        return row;
      }),
    put: ({ peer, digest }) =>
      access((db) => {
        db.prepare('INSERT INTO idle VALUES (?, ?, ?)').run(scope, peer, digest);
        db.exec(
          'DELETE FROM idle WHERE rowid IN (SELECT rowid FROM idle ORDER BY rowid DESC LIMIT -1 OFFSET 256)'
        );
      }),
  };
}

export const createCliSqliteRepoStore = async (
  workspaceId: WorkspaceId,
  onWriteFailure?: (error: Error) => void,
  baseDir = getLoroRepoStorageBaseDir(workspaceId)
): Promise<CliSqliteRepoStore> => {
  await fs.mkdir(baseDir, { recursive: true });

  // Do not import the pre-SQLite remote-cursors.json file. Those cursors were
  // only durable together with FileSystemStorageAdaptor snapshots; migrating
  // cursors without doc/meta state could skip required stream replay.
  const dbPath = path.join(baseDir, 'repo.sqlite3');
  await initializeNewSqliteAutoVacuum(dbPath);
  const sqliteStore = new SqliteRepoStore({
    path: dbPath,
    onWriteFailure,
    resolveStreamUrlAliases: getLoroStreamsRemoteCursorUrlAliases,
  });
  // Lock contention reported for this database will name its other openers.
  sqliteLockReporterLegacy.register(dbPath);

  return {
    workspaceId,
    sqliteStore,
    storageAdapter: sqliteStore.storage,
    sharedDocumentRemoteCursorStore: new AliasedRemoteCursorStore(sqliteStore.cursorStore),
    dbPath,
    baseDir,
  };
};

/** Shared cursors are daemon-owned; commands persist covered progress in their own table. */
export type DocumentCursorScope = 'shared-durable' | 'process';

const PROCESS_DOC_CURSORS_TABLE = 'cli_process_doc_cursors';
const PROCESS_DOC_CURSORS_INDEX = 'idx_cli_process_doc_cursors_doc_id';
const PROCESS_CURSOR_BUSY_RETRY_MS = 750;
const PROCESS_CURSOR_BUSY_BASE_DELAY_MS = 5;
const PROCESS_CURSOR_BUSY_MAX_DELAY_MS = 100;

type PersistedDocumentRecord = {
  readonly docId: string;
  readonly docRef: WeakRef<LoroDoc>;
  readonly version: ReadonlyMap<string, number>;
};

type ProcessDocumentCursorPersistence = {
  readonly store: CliSqliteRepoStore;
  loadCapturedProcessCursor(streamUrl: string): RemoteCursor | null;
  persistProcessCursor(docId: string, cursor: RemoteCursor, readerKey?: string): Promise<void>;
  deleteProcessCursor(streamUrl: string): Promise<void>;
};

const isSqliteBusyError = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.startsWith('SQLITE_BUSY');
};

const parseValidCursorVersion = (value: unknown): Record<string, number> | null => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return null;
  const version: Record<string, number> = {};
  for (const [peer, clock] of entries) {
    if (typeof clock !== 'number' || !Number.isSafeInteger(clock) || clock < 0) return null;
    version[peer] = clock;
  }
  return version;
};

const isValidResumableCursor = (
  cursor: RemoteCursor | null | undefined
): cursor is RemoteCursor => {
  if (!cursor) return false;
  if (typeof cursor.streamUrl !== 'string' || cursor.streamUrl.length === 0) return false;
  if (
    typeof cursor.nextOffset !== 'string' ||
    cursor.nextOffset.length === 0 ||
    cursor.nextOffset === '-1'
  ) {
    return false;
  }
  return parseValidCursorVersion(cursor.serverLowerBoundVersion) !== null;
};

const isVersionCoveredByMap = (
  appliedVersion: ReadonlyMap<string, number>,
  lowerBound: Record<string, number>
): boolean => {
  const entries = Object.entries(lowerBound);
  return (
    entries.length > 0 && entries.every(([peer, clock]) => (appliedVersion.get(peer) ?? 0) >= clock)
  );
};

const cursorMissReason = (
  doc: LoroDoc | undefined,
  cursor: RemoteCursor | null | undefined
): CursorReason | undefined => {
  if (!cursor) return 'empty_store';
  if (!isValidResumableCursor(cursor)) return 'decode_failed';
  if (!doc || doc.isDetached()) return 'coverage_failed';
  if ((doc.exportPendingUpdates()?.byteLength ?? 0) > 0) return 'pending';
  const lowerBound = parseValidCursorVersion(cursor.serverLowerBoundVersion);
  if (!lowerBound) return 'decode_failed';
  if (!isVersionCoveredByMap(new Map<string, number>(doc.version().toJSON()), lowerBound))
    return 'coverage_failed';
  return undefined;
};

const parseByteOffset = (offset: string): bigint | null =>
  /^\d+$/.test(offset) ? BigInt(offset) : null;

const strictlyDominatesVersion = (
  candidate: Record<string, number>,
  existing: Record<string, number>
): boolean => {
  for (const [peer, clock] of Object.entries(existing)) {
    if ((candidate[peer] ?? 0) < clock) return false;
  }
  for (const [peer, clock] of Object.entries(candidate)) {
    if (clock > (existing[peer] ?? 0)) return true;
  }
  return false;
};

const compareResumableCursors = (left: RemoteCursor, right: RemoteCursor): number => {
  const leftOffset = parseByteOffset(left.nextOffset);
  const rightOffset = parseByteOffset(right.nextOffset);
  if (leftOffset !== null && rightOffset !== null && leftOffset !== rightOffset) {
    return leftOffset > rightOffset ? 1 : -1;
  }
  const leftVersion = parseValidCursorVersion(left.serverLowerBoundVersion);
  const rightVersion = parseValidCursorVersion(right.serverLowerBoundVersion);
  if (leftVersion && rightVersion) {
    if (strictlyDominatesVersion(leftVersion, rightVersion)) return 1;
    if (strictlyDominatesVersion(rightVersion, leftVersion)) return -1;
  }
  return 0;
};

const selectMoreAdvancedCursor = (
  left: RemoteCursor | null,
  right: RemoteCursor | null
): RemoteCursor | null => {
  if (!left) return right;
  if (!right) return left;
  const comparison = compareResumableCursors(left, right);
  if (comparison > 0) return left;
  if (comparison < 0) return right;
  return left.updatedAtMs >= right.updatedAtMs ? left : right;
};

const hasProcessCursorTable = (database: Database.Database): boolean =>
  database
    .prepare(
      `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '${PROCESS_DOC_CURSORS_TABLE}'`
    )
    .get() !== undefined;

const ensureProcessCursorTable = (database: Database.Database): void => {
  database.exec(`
    CREATE TABLE IF NOT EXISTS "${PROCESS_DOC_CURSORS_TABLE}" (
      stream_url TEXT PRIMARY KEY,
      doc_id TEXT NOT NULL,
      next_offset TEXT NOT NULL,
      server_lower_bound_version TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      cold_reader TEXT
    );
    CREATE INDEX IF NOT EXISTS "${PROCESS_DOC_CURSORS_INDEX}"
      ON "${PROCESS_DOC_CURSORS_TABLE}"(doc_id);
  `);
};

// Old binaries can still advance a row without touching the optional column.
// Bind the handoff to the cursor value so a stale tag cannot authorize a refresh.
function coldReaderTag(readerKey: string, cursor: RemoteCursor): string {
  return createHash('sha256')
    .update(readerKey)
    .update(
      JSON.stringify([
        cursor.streamUrl,
        cursor.nextOffset,
        cursor.serverLowerBoundVersion,
        cursor.updatedAtMs,
      ])
    )
    .digest('hex');
}

const parseProcessCursorRow = (row: {
  stream_url: string;
  next_offset: string;
  server_lower_bound_version: string;
  updated_at_ms: number;
}): RemoteCursor | null => {
  let parsedVersion: unknown;
  try {
    parsedVersion = JSON.parse(row.server_lower_bound_version);
  } catch {
    return null;
  }
  const serverLowerBoundVersion = parseValidCursorVersion(parsedVersion);
  if (!serverLowerBoundVersion) return null;
  const cursor: RemoteCursor = {
    streamUrl: row.stream_url,
    nextOffset: row.next_offset,
    serverLowerBoundVersion,
    updatedAtMs: row.updated_at_ms,
  };
  return isValidResumableCursor(cursor) ? cursor : null;
};

const readProcessDocCursorsForDoc = (
  database: Database.Database,
  docId: string,
  readerKey?: string
): Map<string, RemoteCursor> => {
  const captured = new Map<string, RemoteCursor>();
  try {
    if (!database.open || !hasProcessCursorTable(database)) return captured;
    const rows = database
      .prepare(
        `SELECT stream_url, next_offset, server_lower_bound_version, updated_at_ms${readerKey ? ', cold_reader' : ''}
         FROM "${PROCESS_DOC_CURSORS_TABLE}"
         WHERE doc_id = ?`
      )
      .all(docId) as Array<{
      stream_url: string;
      next_offset: string;
      server_lower_bound_version: string;
      updated_at_ms: number;
      cold_reader?: string;
    }>;
    for (const row of rows) {
      const cursor = parseProcessCursorRow(row);
      if (cursor && (!readerKey || row.cold_reader === coldReaderTag(readerKey, cursor)))
        captured.set(cursor.streamUrl, cursor);
    }
  } catch {
    captured.clear();
  }
  return captured;
};

const loadCapturedProcessCursor = (
  seedsByStreamId: ReadonlyMap<string, ReadonlyMap<string, RemoteCursor>>,
  streamUrl: string
): RemoteCursor | null => {
  let streamId: string;
  try {
    streamId = decodeURIComponent(new URL(streamUrl).pathname.split('/').at(-1) ?? '');
  } catch {
    return null;
  }
  const seeds = seedsByStreamId.get(streamId);
  if (!seeds || seeds.size === 0) return null;
  let best: RemoteCursor | null = null;
  for (const candidateUrl of [streamUrl, ...getLoroStreamsRemoteCursorUrlAliases(streamUrl)]) {
    const candidate = seeds.get(candidateUrl);
    if (!candidate) continue;
    const normalized: RemoteCursor =
      candidate.streamUrl === streamUrl ? candidate : { ...candidate, streamUrl };
    best = selectMoreAdvancedCursor(best, normalized);
  }
  return best ? structuredClone(best) : null;
};

const runProcessCursorWrite = async (
  database: Database.Database | undefined,
  write: (db: Database.Database) => void
): Promise<boolean> => {
  if (!database?.open) return false;
  const deadline = Date.now() + PROCESS_CURSOR_BUSY_RETRY_MS;
  for (let attempt = 0; ; attempt += 1) {
    if (attempt > 0) {
      const delay = Math.min(
        PROCESS_CURSOR_BUSY_MAX_DELAY_MS,
        PROCESS_CURSOR_BUSY_BASE_DELAY_MS * 2 ** (attempt - 1)
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    if (!database.open) return false;
    try {
      write(database);
      return true;
    } catch (error) {
      if (!isSqliteBusyError(error) || Date.now() >= deadline) return false;
    }
  }
};

const hasExclusiveWriterLease = (database: Database.Database): boolean => {
  const hasTable =
    database
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'writer_owner'`)
      .get() !== undefined;
  if (!hasTable) return false;
  return database.prepare('SELECT 1 FROM writer_owner WHERE id = 1').get() !== undefined;
};

// Read within the caller's transaction without changing Repo's compaction or digest cache.
function readDurableDoc(db: Database.Database, docId: string): LoroDoc {
  const row = db.prepare('SELECT snapshot FROM docs WHERE doc_id = ?').get(docId) as
    | { snapshot: Uint8Array }
    | undefined;
  const doc = row ? LoroDoc.fromSnapshot(row.snapshot) : new LoroDoc();
  try {
    const updates = db.prepare('SELECT update_data FROM doc_updates WHERE doc_id = ? ORDER BY id');
    for (const update of updates.iterate(docId) as Iterable<{ update_data: Uint8Array }>) {
      doc.import(update.update_data);
    }
    return doc;
  } catch (error) {
    doc.free();
    throw error;
  }
}

/**
 * For an unowned Loro replica the Repo's snapshot digest is an exact cache
 * key only in the absence of incremental rows. Read both in one transaction so
 * concurrent CLI writes cannot put a new digest on an old projection. Never
 * cache bodies or compare timestamps. Unversioned bases are never cached.
 */
export function createStoredSessionListReader(store: CliSqliteRepoStore) {
  type Entry = { digest: string; busy: boolean | Promise<boolean> };
  const cache = new Map<SessionId, Entry>();
  const db = getSqliteRepoDatabase(store);
  const digest = db.prepare<[string], { digest: string }>(`
    SELECT snapshot_digest AS digest FROM docs d WHERE doc_id = ? AND snapshot_digest <> ''
      AND NOT EXISTS (SELECT 1 FROM doc_updates u WHERE u.doc_id = d.doc_id)
  `);
  // Read the same transaction's base and pending deltas on a miss. A bare
  // Repo handle may still point at the state before a different CLI's write.
  const read = db.transaction((sessionId: SessionId) => {
    const docId = getSessionRoomId(sessionId);
    const version = digest.get(docId)?.digest;
    const cached = cache.get(sessionId);
    if (version && cached?.digest === version) return cached;
    return { version, doc: readDurableDoc(db, docId) };
  });
  return async (sessionId: SessionId): Promise<boolean | undefined> => {
    let result: ReturnType<typeof read>;
    try {
      result = read.deferred(sessionId);
    } catch (error) {
      // The normal Repo reader owns lock retries.
      if (isSqliteBusyError(error)) return undefined;
      throw error;
    }
    if ('busy' in result) return result.busy;
    const { version, doc } = result;
    // Concurrent scans share the work for this exact digest. Once settled,
    // retain only the boolean, never a request's async context or a failure.
    const busy = isLoroSessionBusy(sessionId, doc);
    const entry: Entry | undefined = version ? { digest: version, busy } : undefined;
    try {
      if (!entry) return await busy;
      if (!cache.has(sessionId) && cache.size >= 4096) {
        const oldest = cache.keys().next();
        if (!oldest.done) cache.delete(oldest.value);
      }
      cache.set(sessionId, entry);
      entry.busy = await busy;
      return entry.busy;
    } catch (error) {
      if (entry && cache.get(sessionId) === entry) cache.delete(sessionId);
      throw error;
    } finally {
      doc.free();
    }
  };
}

/** Read a sibling CLI's committed operations without moving the live replica's
 * cursor. Keep the temporary WASM document scoped to the synchronous probe. */
export function readDurableUpdate(
  store: CliSqliteRepoStore,
  docId: string,
  live: LoroDoc,
  accept: (snapshot: LoroDoc) => boolean
): Uint8Array | undefined {
  const db = getSqliteRepoDatabase(store);
  const snapshot = db.transaction(() => readDurableDoc(db, docId)).deferred();
  try {
    return accept(snapshot) ? snapshot.export({ mode: 'update', from: live.version() }) : undefined;
  } finally {
    snapshot.free();
  }
}

function canRepairProcessCursor(
  db: Database.Database,
  docId: string,
  existing: RemoteCursor,
  captured: RemoteCursor | undefined,
  candidate: RemoteCursor
): boolean {
  if (
    !captured ||
    existing.nextOffset !== candidate.nextOffset ||
    parseByteOffset(candidate.nextOffset) === null ||
    JSON.stringify(captured) !== JSON.stringify(existing)
  )
    return false;
  if (
    JSON.stringify(candidate.serverLowerBoundVersion) ===
    JSON.stringify(existing.serverLowerBoundVersion)
  )
    return false;
  const durable = readDurableDoc(db, docId);
  try {
    return (
      cursorMissReason(durable, candidate) === undefined &&
      cursorMissReason(durable, existing) === 'coverage_failed'
    );
  } finally {
    durable.free();
  }
}

const persistProcessDocCursor = async (
  database: Database.Database | undefined,
  docId: string,
  cursor: RemoteCursor,
  captured: ReadonlyMap<string, RemoteCursor> | undefined,
  readerKey?: string
): Promise<void> => {
  const aliases = getLoroStreamsRemoteCursorUrlAliases(cursor.streamUrl);
  const allUrls = [cursor.streamUrl, ...aliases];
  await runProcessCursorWrite(database, (db) => {
    db.transaction(() => {
      if (hasExclusiveWriterLease(db)) return;
      ensureProcessCursorTable(db);
      const docPresent =
        db
          .prepare(
            `SELECT 1 FROM docs WHERE doc_id = ?
             UNION ALL
             SELECT 1 FROM doc_updates WHERE doc_id = ?
             LIMIT 1`
          )
          .get(docId, docId) !== undefined;
      if (!docPresent) return;

      const selectExisting = db.prepare(
        `SELECT doc_id, stream_url, next_offset, server_lower_bound_version, updated_at_ms
         FROM "${PROCESS_DOC_CURSORS_TABLE}"
         WHERE stream_url = ?`
      );
      let bestExisting: RemoteCursor | null = null;
      let rows = 0;
      for (const url of allUrls) {
        const row = selectExisting.get(url) as
          | {
              doc_id: string;
              stream_url: string;
              next_offset: string;
              server_lower_bound_version: string;
              updated_at_ms: number;
            }
          | undefined;
        if (!row) continue;
        if (row.doc_id !== docId) return;
        rows++;
        const parsed = parseProcessCursorRow(row);
        if (parsed) bestExisting = selectMoreAdvancedCursor(bestExisting, parsed);
      }
      if (bestExisting && compareResumableCursors(cursor, bestExisting) <= 0) {
        if (
          rows !== 1 ||
          !canRepairProcessCursor(
            db,
            docId,
            bestExisting,
            captured?.get(bestExisting.streamUrl),
            cursor
          )
        )
          return;
      }

      if (
        !db
          .prepare(
            "SELECT 1 FROM pragma_table_info('cli_process_doc_cursors') WHERE name = 'cold_reader'"
          )
          .get()
      ) {
        db.exec(`ALTER TABLE "${PROCESS_DOC_CURSORS_TABLE}" ADD COLUMN cold_reader TEXT`);
      }
      db.prepare(
        `INSERT INTO "${PROCESS_DOC_CURSORS_TABLE}" (
           stream_url, doc_id, next_offset, server_lower_bound_version, updated_at_ms, cold_reader
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(stream_url) DO UPDATE SET
           doc_id = excluded.doc_id,
           next_offset = excluded.next_offset,
           server_lower_bound_version = excluded.server_lower_bound_version,
           updated_at_ms = excluded.updated_at_ms, cold_reader = excluded.cold_reader`
      ).run(
        cursor.streamUrl,
        docId,
        cursor.nextOffset,
        JSON.stringify(cursor.serverLowerBoundVersion),
        cursor.updatedAtMs,
        readerKey ? coldReaderTag(readerKey, cursor) : null
      );

      if (aliases.length > 0) {
        const deleteAlias = db.prepare(
          `DELETE FROM "${PROCESS_DOC_CURSORS_TABLE}" WHERE stream_url = ?`
        );
        for (const alias of aliases) {
          if (alias !== cursor.streamUrl) deleteAlias.run(alias);
        }
      }
    }).immediate();
  });
};

const deleteProcessDocCursorByUrl = async (
  database: Database.Database | undefined,
  streamUrl: string
): Promise<void> => {
  const urls = [streamUrl, ...getLoroStreamsRemoteCursorUrlAliases(streamUrl)];
  await runProcessCursorWrite(database, (db) => {
    db.transaction(() => {
      if (hasExclusiveWriterLease(db) || !hasProcessCursorTable(db)) return;
      const stmt = db.prepare(`DELETE FROM "${PROCESS_DOC_CURSORS_TABLE}" WHERE stream_url = ?`);
      for (const url of urls) stmt.run(url);
    }).immediate();
  });
};

const deleteProcessDocCursorsByDocId = async (
  database: Database.Database | undefined,
  docId: string,
  cursorUrls: Iterable<string>
): Promise<void> => {
  const expandedUrls = new Set<string>();
  for (const url of cursorUrls) {
    expandedUrls.add(url);
    for (const alias of getLoroStreamsRemoteCursorUrlAliases(url)) {
      expandedUrls.add(alias);
    }
  }
  await runProcessCursorWrite(database, (db) => {
    db.transaction(() => {
      if (hasExclusiveWriterLease(db) || !hasProcessCursorTable(db)) return;
      db.prepare(`DELETE FROM "${PROCESS_DOC_CURSORS_TABLE}" WHERE doc_id = ?`).run(docId);
      if (expandedUrls.size > 0) {
        const stmt = db.prepare(`DELETE FROM "${PROCESS_DOC_CURSORS_TABLE}" WHERE stream_url = ?`);
        for (const url of expandedUrls) stmt.run(url);
      }
    }).immediate();
  });
};

function pendingFingerprint(doc: LoroDoc): string | undefined {
  const pending = doc.exportPendingUpdates();
  if (!pending?.byteLength) return undefined;
  return createHash('sha256').update(doc.version().encode()).update(pending).digest('hex');
}

export const isEmptyReplica = (doc: LoroDoc): boolean =>
  !doc.isDetached() && doc.version().toJSON().size === 0 && !doc.exportPendingUpdates()?.byteLength;

export class ProcessDocumentRemoteCursorStore implements RemoteCursorStore {
  private readonly readerKeys = new WeakMap<LoroDoc, string>();
  private readonly cursors = new Map<string, RemoteCursor | null>();
  private readonly documents = new Map<string, WeakRef<LoroDoc>>();
  private readonly persistedDocuments = new Map<string, PersistedDocumentRecord>();

  constructor(
    private readonly shared: Pick<RemoteCursorStore, 'load'>,
    private readonly persistence?: ProcessDocumentCursorPersistence
  ) {}

  get repositoryDirectory(): string | undefined {
    return this.persistence?.store.baseDir;
  }

  isPendingRetryDeferred(key: string, doc: LoroDoc): boolean {
    if (!this.persistence) return false;
    const fingerprint = pendingFingerprint(doc);
    if (!fingerprint) return false;
    try {
      const db = getSqliteRepoDatabase(this.persistence.store);
      const now = Date.now();
      return !!db
        .prepare(`SELECT 1 FROM cli_process_pending_retries
        WHERE key = ? AND fingerprint = ? AND failed_at_ms > ? AND failed_at_ms <= ?`)
        .get(key, fingerprint, now - 30_000, now);
    } catch {
      return false;
    }
  }

  deferPendingRetry(key: string, doc: LoroDoc): void {
    if (!this.persistence) return;
    const fingerprint = pendingFingerprint(doc);
    if (!fingerprint) return;
    const db = getSqliteRepoDatabase(this.persistence.store);
    try {
      db.transaction(() => {
        if (hasExclusiveWriterLease(db)) return;
        db.exec(`CREATE TABLE IF NOT EXISTS cli_process_pending_retries
          (key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, failed_at_ms INTEGER NOT NULL)`);
        const now = Date.now();
        db.prepare(
          'DELETE FROM cli_process_pending_retries WHERE failed_at_ms <= ? OR failed_at_ms > ?'
        ).run(now - 30_000, now);
        db.prepare('INSERT OR REPLACE INTO cli_process_pending_retries VALUES (?, ?, ?)').run(
          key,
          fingerprint,
          now
        );
      }).immediate();
    } catch {
      // An advisory cooldown must not mask the original sync failure.
    }
  }

  refreshEmptyDocument(docId: string, streamUrl: string, doc: LoroDoc, readerKey: string): void {
    if (!this.persistence || this.cursors.has(streamUrl) || !isEmptyReplica(doc)) return;
    this.readerKeys.set(doc, readerKey);
    const db = getSqliteRepoDatabase(this.persistence.store);
    const captured = db
      .transaction(() => {
        const seeds = readProcessDocCursorsForDoc(db, docId, readerKey);
        const streamId = this.streamId(streamUrl);
        const seed = loadCapturedProcessCursor(new Map([[streamId, seeds]]), streamUrl);
        if (!seed) return;
        return { seed, durable: readDurableDoc(db, docId) };
      })
      .deferred();
    if (!captured) return;
    const { seed, durable } = captured;
    try {
      if (cursorMissReason(durable, seed)) return;
      doc.import(durable.export({ mode: 'snapshot' }));
      if (!cursorMissReason(doc, seed)) this.cursors.set(streamUrl, seed);
    } finally {
      durable.free();
    }
  }

  bindDocument(streamId: string, doc: LoroDoc): void {
    const previous = this.documents.get(streamId);
    if (previous && previous.deref() !== doc) {
      for (const url of [...this.cursors.keys()]) {
        if (this.streamId(url) === streamId) this.cursors.delete(url);
      }
      this.persistedDocuments.delete(streamId);
    }
    this.documents.set(streamId, new WeakRef(doc));
  }

  recordPersistedDocument(streamId: string, docId: string, doc: LoroDoc): void {
    if (doc.isDetached() || (doc.exportPendingUpdates()?.byteLength ?? 0) > 0) {
      this.persistedDocuments.delete(streamId);
      return;
    }
    this.persistedDocuments.set(streamId, {
      docId,
      docRef: new WeakRef(doc),
      version: new Map<string, number>(doc.version().toJSON()),
    });
  }

  async load(
    streamUrl: string,
    note?: (reason?: CursorReason) => void
  ): Promise<RemoteCursor | null> {
    note?.();
    if (this.cursors.has(streamUrl)) return this.cursors.get(streamUrl) ?? null;
    const streamId = this.streamId(streamUrl);
    const doc = this.documents.get(streamId)?.deref();
    const processCursor = this.persistence?.loadCapturedProcessCursor(streamUrl) ?? null;
    const sharedCursor = await this.shared.load(streamUrl);
    // A concurrent save/delete wins over the asynchronous disk read.
    if (this.cursors.has(streamUrl)) return this.cursors.get(streamUrl) ?? null;
    if (doc !== this.documents.get(streamId)?.deref()) return null;
    const sharedMiss = cursorMissReason(doc, sharedCursor);
    const processMiss = cursorMissReason(doc, processCursor);
    const seed = selectMoreAdvancedCursor(
      sharedMiss ? null : sharedCursor,
      processMiss ? null : processCursor
    );
    note?.(seed ? undefined : processCursor ? processMiss : sharedMiss);
    this.cursors.set(streamUrl, seed);
    return seed;
  }

  private streamId(streamUrl: string): string {
    return decodeURIComponent(new URL(streamUrl).pathname.split('/').at(-1) ?? '');
  }

  async save(cursor: RemoteCursor): Promise<void> {
    this.cursors.set(cursor.streamUrl, cursor);
    if (!this.persistence || !isValidResumableCursor(cursor)) return;
    const streamId = this.streamId(cursor.streamUrl);
    const persisted = this.persistedDocuments.get(streamId);
    this.persistedDocuments.delete(streamId);
    if (!persisted) return;
    const boundDoc = this.documents.get(streamId)?.deref();
    if (!boundDoc || boundDoc !== persisted.docRef.deref()) return;
    if (boundDoc.isDetached() || (boundDoc.exportPendingUpdates()?.byteLength ?? 0) > 0) return;
    const lowerBound = parseValidCursorVersion(cursor.serverLowerBoundVersion);
    if (!lowerBound || !isVersionCoveredByMap(persisted.version, lowerBound)) return;
    await this.persistence.persistProcessCursor(
      persisted.docId,
      cursor,
      this.readerKeys.get(boundDoc)
    );
  }

  async delete(streamUrl: string): Promise<void> {
    this.cursors.set(streamUrl, null);
    for (const alias of getLoroStreamsRemoteCursorUrlAliases(streamUrl)) {
      this.cursors.set(alias, null);
    }
    this.persistedDocuments.delete(this.streamId(streamUrl));
    await this.persistence?.deleteProcessCursor(streamUrl);
  }
}

export type SqliteRepoSpaceStats = {
  readonly pageSize: number;
  readonly pageCount: number;
  readonly freelistCount: number;
  readonly autoVacuum: 'none' | 'full' | 'incremental';
};

export type SqliteRepoMaintenanceStore = {
  readonly workspaceId: WorkspaceId;
  readonly dbPath: string;
  isOpen(): boolean;
  listStoredDocIds(): string[];
  listStoredFlockDocIds(): string[];
  listCompactionCandidates(
    minUpdateCount: number,
    minUpdateBytes: number,
    staleCutoffMs: number,
    limit: number,
    maxStoredBytes?: number
  ): string[];
  purgeStoredDoc(docId: string): Promise<void>;
  compactStoredDoc(docId: string): Promise<void>;
  readSpaceStats(): SqliteRepoSpaceStats;
  upgradeToIncrementalAndVacuum(): number;
  runIncrementalVacuumStep(pages: number): number;
  runWalCheckpoint(): void;
};

const decodeAutoVacuum = (value: number): SqliteRepoSpaceStats['autoVacuum'] =>
  value === 2 ? 'incremental' : value === 1 ? 'full' : 'none';

export const createSqliteRepoMaintenanceStore = (
  store: CliSqliteRepoStore,
  _scope: 'shared-durable',
  bucketId: string | (() => string | undefined) = LORO_STREAMS_BUCKET_ID
): SqliteRepoMaintenanceStore => {
  const openDb = (): Database.Database | null => {
    const db = getSqliteRepoDatabase(store);
    return db.open ? db : null;
  };

  const readSpaceStats = (): SqliteRepoSpaceStats => {
    const db = openDb();
    if (!db) return { pageSize: 4096, pageCount: 0, freelistCount: 0, autoVacuum: 'none' };
    return {
      pageSize: Number(db.pragma('page_size', { simple: true }) ?? 4096),
      pageCount: Number(db.pragma('page_count', { simple: true }) ?? 0),
      freelistCount: Number(db.pragma('freelist_count', { simple: true }) ?? 0),
      autoVacuum: decodeAutoVacuum(Number(db.pragma('auto_vacuum', { simple: true }) ?? 0)),
    };
  };

  return {
    workspaceId: store.workspaceId,
    dbPath: store.dbPath,
    isOpen: () => openDb() !== null,
    listStoredDocIds: () => {
      const db = openDb();
      if (!db) return [];
      const rows = db
        .prepare('SELECT doc_id FROM docs UNION SELECT doc_id FROM doc_updates')
        .all() as Array<{ doc_id: string }>;
      return rows.map((row) => row.doc_id);
    },
    listStoredFlockDocIds: () => {
      const db = openDb();
      if (!db) return [];
      const rows = db
        .prepare(
          'SELECT flock_doc_id FROM flock_docs UNION SELECT flock_doc_id FROM flock_doc_updates'
        )
        .all() as Array<{ flock_doc_id: string }>;
      return rows.map((row) => row.flock_doc_id);
    },
    listCompactionCandidates: (
      minUpdateCount,
      minUpdateBytes,
      staleCutoffMs,
      limit,
      maxStoredBytes
    ) => {
      const db = openDb();
      if (!db) return [];
      const maxBytesParam =
        maxStoredBytes !== undefined && maxStoredBytes > 0 ? maxStoredBytes : null;
      const rows = db
        .prepare(
          `SELECT c.doc_id
           FROM (
             SELECT
               doc_id,
               COUNT(*) AS update_count,
               COALESCE(SUM(LENGTH(update_data)), 0) AS update_bytes,
               MAX(created_at) AS newest_created_at
             FROM doc_updates
             GROUP BY doc_id
             HAVING update_count >= ? OR update_bytes >= ? OR newest_created_at <= ?
           ) c
           LEFT JOIN docs d ON d.doc_id = c.doc_id
           WHERE ? IS NULL OR COALESCE(LENGTH(d.snapshot), 0) + c.update_bytes <= ?
           ORDER BY c.update_bytes DESC
           LIMIT ?`
        )
        .all(
          minUpdateCount,
          minUpdateBytes,
          staleCutoffMs,
          maxBytesParam,
          maxBytesParam,
          limit
        ) as Array<{ doc_id: string }>;
      return rows.map((row) => row.doc_id);
    },
    purgeStoredDoc: async (docId) => {
      const db = openDb();
      if (!db) return;
      const cursorUrls = new Set<string>(
        (await store.storageAdapter.docCursorIndex?.load(docId)) ?? []
      );
      const resolvedBucketId = typeof bucketId === 'function' ? bucketId() : bucketId;
      if (resolvedBucketId) {
        for (const url of findDocumentRemoteCursorUrls(
          db,
          store.workspaceId,
          docId,
          resolvedBucketId
        )) {
          cursorUrls.add(url);
        }
      }
      for (const url of cursorUrls) {
        await store.sharedDocumentRemoteCursorStore.delete?.(url);
      }
      await deleteProcessDocCursorsByDocId(db, docId, cursorUrls);
      await store.storageAdapter.docCursorIndex?.delete(docId);
      await store.storageAdapter.deleteDoc?.(docId);
    },
    compactStoredDoc: async (docId) => {
      if (!openDb()) return;
      const doc = await store.storageAdapter.loadDoc(docId);
      (doc as { free?: () => void } | undefined)?.free?.();
    },
    readSpaceStats,
    upgradeToIncrementalAndVacuum: () => {
      const db = openDb();
      if (!db) return 0;
      const before = Number(db.pragma('freelist_count', { simple: true }) ?? 0);
      db.pragma('auto_vacuum = INCREMENTAL');
      db.exec('VACUUM');
      const after = Number(db.pragma('freelist_count', { simple: true }) ?? 0);
      return Math.max(0, before - after);
    },
    runIncrementalVacuumStep: (pages) => {
      const db = openDb();
      if (!db) return 0;
      const before = Number(db.pragma('freelist_count', { simple: true }) ?? 0);
      if (before <= 0) return 0;
      db.pragma(`incremental_vacuum(${Math.max(1, Math.floor(pages))})`);
      const after = Number(db.pragma('freelist_count', { simple: true }) ?? 0);
      return Math.max(0, before - after);
    },
    runWalCheckpoint: () => {
      const db = openDb();
      if (!db) return;
      db.pragma('wal_checkpoint(TRUNCATE)');
    },
  };
};

export const createDocumentRemoteCursorStore = (
  store: CliSqliteRepoStore,
  scope: DocumentCursorScope,
  bucketId: string | (() => string | undefined) = LORO_STREAMS_BUCKET_ID
): RemoteCursorStore => {
  if (scope === 'shared-durable') return store.sharedDocumentRemoteCursorStore;
  const database = getSqliteRepoDatabase(store);
  const processSeedsByStreamId = new Map<string, Map<string, RemoteCursor>>();
  return new ProcessDocumentRemoteCursorStore(
    store.sqliteStore.createProcessDocumentCursorStore({
      // Older Lody writers did not populate docCursorIndex. Resolve only this
      // workspace/document/bucket's existing URLs inside the capture transaction.
      documentStreamUrls: (docId) => {
        const streamId = getLoroStreamIdForDocId(store.workspaceId, docId);
        if (database?.open) {
          processSeedsByStreamId.set(streamId, readProcessDocCursorsForDoc(database, docId));
        }
        const resolvedBucketId = typeof bucketId === 'function' ? bucketId() : bucketId;
        return resolvedBucketId
          ? findDocumentRemoteCursorUrls(database, store.workspaceId, docId, resolvedBucketId)
          : [];
      },
      resolveStreamUrlAliases: getLoroStreamsRemoteCursorUrlAliases,
    }),
    {
      store,
      loadCapturedProcessCursor: (streamUrl) =>
        loadCapturedProcessCursor(processSeedsByStreamId, streamUrl),
      persistProcessCursor: (docId, cursor, readerKey) =>
        persistProcessDocCursor(
          database,
          docId,
          cursor,
          processSeedsByStreamId.get(getLoroStreamIdForDocId(store.workspaceId, docId)),
          readerKey
        ),
      deleteProcessCursor: async (streamUrl) => {
        try {
          const streamId = decodeURIComponent(new URL(streamUrl).pathname.split('/').at(-1) ?? '');
          const seeds = processSeedsByStreamId.get(streamId);
          if (seeds) {
            seeds.delete(streamUrl);
            for (const alias of getLoroStreamsRemoteCursorUrlAliases(streamUrl)) {
              seeds.delete(alias);
            }
          }
        } catch {}
        await deleteProcessDocCursorByUrl(database, streamUrl);
      },
    }
  );
};

/** Only the daemon publishes metadata; commands keep their modifications private. */
export function createCliIncompleteRecoveryStore(
  store: CliSqliteRepoStore,
  scope: DocumentCursorScope
) {
  const directory = path.join(store.baseDir, 'incomplete-recovery');
  const local = new Map<string, unknown>();
  const fileOf = (key: string) =>
    path.join(directory, createHash('sha256').update(key).digest('hex') + '.json');
  return createAliasedIncompleteRecoveryStore({
    async load(key) {
      if (local.has(key)) return local.get(key);
      try {
        return JSON.parse(await fs.readFile(fileOf(key), 'utf8')) as unknown;
      } catch {
        return null;
      }
    },
    async save(key, value) {
      if (scope === 'process') {
        local.set(key, value);
        return;
      }
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = fileOf(key) + '.' + randomUUID();
      try {
        await fs.writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
        await fs.rename(temporary, fileOf(key));
      } finally {
        await fs.rm(temporary, { force: true });
      }
    },
    async delete(key) {
      if (scope === 'process') {
        local.set(key, null);
        return;
      }
      await fs.rm(fileOf(key), { force: true });
    },
  });
}
