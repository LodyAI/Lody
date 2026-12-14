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
  createLoroStreamUrl,
  LORO_STREAMS_BUCKET_ID,
  type WorkspaceId,
} from '@lody/shared';
import { SqliteRepoStore } from 'loro-repo/storage/sqlite';
import { getLoroRepoStorageBaseDir } from '@lody/shared/node/installation-profile';
import type { LoroDoc } from 'loro-crdt';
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

/** Shared cursors are daemon-owned; commands may only seed covered document progress. */
export type DocumentCursorScope = 'shared-durable' | 'process';

export class ProcessDocumentRemoteCursorStore implements RemoteCursorStore {
  private readonly cursors = new Map<string, RemoteCursor | null>();
  private readonly documents = new Map<string, WeakRef<LoroDoc>>();

  constructor(private readonly shared: Pick<RemoteCursorStore, 'load'>) {}

  bindDocument(streamId: string, doc: LoroDoc): void {
    const previous = this.documents.get(streamId);
    if (previous && previous.deref() !== doc) {
      for (const url of this.cursors.keys()) {
        if (this.streamId(url) === streamId) this.cursors.set(url, null);
      }
    }
    this.documents.set(streamId, new WeakRef(doc));
  }

  async load(streamUrl: string): Promise<RemoteCursor | null> {
    if (this.cursors.has(streamUrl)) return this.cursors.get(streamUrl) ?? null;
    const streamId = this.streamId(streamUrl);
    const doc = this.documents.get(streamId)?.deref();
    const cursor = await this.shared.load(streamUrl);
    // A concurrent save/delete wins over the asynchronous disk read.
    if (this.cursors.has(streamUrl)) return this.cursors.get(streamUrl) ?? null;
    if (doc !== this.documents.get(streamId)?.deref()) return null;
    const version = doc ? new Map<string, number>(doc.version().toJSON()) : undefined;
    const hasPending = (doc?.exportPendingUpdates()?.byteLength ?? 0) > 0;
    const clocks = cursor ? Object.entries(cursor.serverLowerBoundVersion) : [];
    const covered =
      version &&
      !hasPending &&
      clocks.length > 0 &&
      clocks.every(
        ([peer, clock]) =>
          typeof clock === 'number' &&
          Number.isSafeInteger(clock) &&
          clock >= 0 &&
          (version.get(peer) ?? 0) >= clock
      );
    const seed = covered ? cursor : null;
    this.cursors.set(streamUrl, seed);
    return seed;
  }

  private streamId(streamUrl: string): string {
    return decodeURIComponent(new URL(streamUrl).pathname.split('/').at(-1) ?? '');
  }

  async save(cursor: RemoteCursor): Promise<void> {
    this.cursors.set(cursor.streamUrl, cursor);
  }

  async delete(streamUrl: string): Promise<void> {
    this.cursors.set(streamUrl, null);
    for (const alias of getLoroStreamsRemoteCursorUrlAliases(streamUrl)) {
      this.cursors.set(alias, null);
    }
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
  return new ProcessDocumentRemoteCursorStore(
    store.sqliteStore.createProcessDocumentCursorStore({
      // Older Lody writers did not populate docCursorIndex. Resolve only this
      // workspace/document/bucket's existing URLs inside the capture transaction.
      documentStreamUrls: (docId) => {
        const resolvedBucketId = typeof bucketId === 'function' ? bucketId() : bucketId;
        return resolvedBucketId
          ? findDocumentRemoteCursorUrls(
              getSqliteRepoDatabase(store),
              store.workspaceId,
              docId,
              resolvedBucketId
            )
          : [];
      },
      resolveStreamUrlAliases: getLoroStreamsRemoteCursorUrlAliases,
    })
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
