import { META_ROOM, RepoRpcError } from '@loro-dev/loro-repo-client';
import type {
  FlockOp,
  FlockReadSelector,
  FlockStateEntry,
  JsonValue,
  RepoClient,
} from '@loro-dev/loro-repo-client';
import type {
  ExternalMetadataCommand,
  ExternalMetadataSnapshot,
  IncrementalExternalMetadataAdapter,
  IncrementalExternalMetadataUpdate,
  JsonObject,
  RepoDocMeta,
  RepoFlockDocMeta,
} from 'loro-repo';
import { isNativeSessionDocId } from '../native-workspace-meta-ipc';
import {
  nativeRoomEncryption,
  nativeWriteOptions,
  observeFlock,
  syncNativeColdRooms,
  nativeLocalImportOptions,
  withNativeWriter,
  type FlockObservation,
} from './native-repo';

/**
 * Native Workspace Meta uses the legacy Meta Flock layout unchanged, so the
 * migrated file and new writes share one keyspace: `e/<doc>` existence,
 * `m/<doc>/<field>` metadata, `f|ld/<doc>/...` and `ts/<doc>` body bookkeeping,
 * `ef/<flock>` existence and `efx/<flock>` expiry.
 */
const DOC_BODY_PREFIXES = ['m', 'f', 'ld'] as const;
const READ_BUDGET = { maxRows: 4096, maxBytes: 1024 * 1024 };
const MAX_CONFLICT_RETRIES = 4;
/** A takeover of the host completes in about a second; past this the write fails as unsent. */
const HANDOFF_WAIT_MS = 30_000;

/** The engine refused because it is handing the directory to its successor: nothing applied. */
const isHandingOff = (error: unknown) =>
  error instanceof RepoRpcError &&
  `${error.message} ${String((error as { detail?: unknown }).detail ?? '')}`.includes(
    'ENGINE_HANDING_OFF'
  );

/** Resolves on the next connection (after the current one is lost), within `ms`. */
function nextConnection(client: RepoClient, ms: number) {
  return new Promise<void>((resolve, reject) => {
    let lost = client.connectionState !== 'connected';
    const timer = setTimeout(() => {
      off();
      reject(new Error('native_repo_handoff_timeout'));
    }, ms);
    const off = client.onConnectionStateChange((state) => {
      if (state !== 'connected') lost = true;
      else if (lost) {
        clearTimeout(timer);
        off();
        resolve();
      }
    });
  });
}

type DocState = { exists?: boolean; legacyMeta: JsonObject; fieldMeta: JsonObject };
type FlockState = { exists?: boolean; expiresAtMs?: number };

const isPlainRecord = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Incremental projection; each entry touches one doc or Flock row. */
class Projection {
  readonly docs = new Map<string, DocState>();
  readonly flocks = new Map<string, FlockState>();
  apply(entries: readonly FlockStateEntry[], docIds: Set<string>, flockIds: Set<string>) {
    for (const entry of entries) {
      const [family, id, field] = entry.key;
      if (typeof id !== 'string') continue;
      if (family === 'e' && entry.key.length === 2) {
        const doc = this.doc(id);
        doc.exists = !entry.deleted && typeof entry.value === 'boolean' ? entry.value : undefined;
        docIds.add(id);
      } else if (family === 'm' && entry.key.length === 2) {
        const doc = this.doc(id);
        doc.legacyMeta = Object.create(null) as JsonObject;
        if (!entry.deleted && isPlainRecord(entry.value)) {
          for (const [k, v] of Object.entries(entry.value)) {
            if (v !== undefined) doc.legacyMeta[k] = v;
          }
        }
        docIds.add(id);
      } else if (family === 'm' && entry.key.length === 3 && typeof field === 'string') {
        const doc = this.doc(id);
        if (entry.deleted) delete doc.fieldMeta[field];
        else doc.fieldMeta[field] = entry.value as JsonObject[string];
        docIds.add(id);
      } else if (family === 'ef' && entry.key.length === 2) {
        this.flock(id).exists =
          !entry.deleted && typeof entry.value === 'boolean' ? entry.value : undefined;
        flockIds.add(id);
      } else if (family === 'efx' && entry.key.length === 2) {
        const value = entry.value;
        this.flock(id).expiresAtMs =
          !entry.deleted && typeof value === 'number' && Number.isFinite(value) && value >= 0
            ? value
            : undefined;
        flockIds.add(id);
      }
    }
  }
  private doc(id: string) {
    let doc = this.docs.get(id);
    if (!doc)
      this.docs.set(
        id,
        (doc = {
          legacyMeta: Object.create(null) as JsonObject,
          fieldMeta: Object.create(null) as JsonObject,
        })
      );
    return doc;
  }
  private flock(id: string) {
    let flock = this.flocks.get(id);
    if (!flock) this.flocks.set(id, (flock = {}));
    return flock;
  }
  docRow(id: string): RepoDocMeta<JsonObject> | undefined {
    const doc = this.docs.get(id);
    if (doc?.exists === undefined) return undefined;
    return { docId: id, deleted: !doc.exists, meta: { ...doc.legacyMeta, ...doc.fieldMeta } };
  }
  flockRow(id: string): RepoFlockDocMeta | undefined {
    const flock = this.flocks.get(id);
    if (flock?.exists === undefined) return undefined;
    return {
      flockDocId: id,
      deleted: !flock.exists,
      ...(flock.expiresAtMs === undefined ? {} : { expiresAtMs: flock.expiresAtMs }),
    };
  }
  snapshot(revision: number): ExternalMetadataSnapshot<JsonObject> {
    const docs: RepoDocMeta<JsonObject>[] = [];
    const flockDocs: RepoFlockDocMeta[] = [];
    for (const id of this.docs.keys()) {
      const row = this.docRow(id);
      if (row) docs.push(row);
    }
    for (const id of this.flocks.keys()) {
      const row = this.flockRow(id);
      if (row) flockDocs.push(row);
    }
    return { revision, docs, flockDocs };
  }
}

type Listener = (update: IncrementalExternalMetadataUpdate<JsonObject>) => void;
type PendingLocalKey = `doc:${string}` | `flock:${string}`;

/** Attributes Meta Flock change events to this adapter's commits vs peer/sync writes. */
class LocalCommitTracker {
  private readonly pending = new Map<PendingLocalKey, number>();
  private readonly txIds = new Set<number>();
  private lastObservedTxId = -1;

  async trackCommit<R extends { txId: number }>(
    key: PendingLocalKey,
    run: () => Promise<R>
  ): Promise<R> {
    this.pending.set(key, (this.pending.get(key) ?? 0) + 1);
    try {
      const res = await run();
      if (res.txId > this.lastObservedTxId) this.txIds.add(res.txId);
      return res;
    } finally {
      const next = (this.pending.get(key) ?? 0) - 1;
      if (next > 0) this.pending.set(key, next);
      else this.pending.delete(key);
    }
  }

  classify(
    txId: number,
    docIds: ReadonlySet<string>,
    flockIds: ReadonlySet<string>
  ): 'local' | 'sync' {
    if (txId > this.lastObservedTxId) this.lastObservedTxId = txId;
    const isLocal =
      this.txIds.delete(txId) ||
      ((docIds.size > 0 || flockIds.size > 0) &&
        [...docIds].every((id) => (this.pending.get(`doc:${id}`) ?? 0) > 0) &&
        [...flockIds].every((id) => (this.pending.get(`flock:${id}`) ?? 0) > 0));
    for (const tx of this.txIds) if (tx <= txId) this.txIds.delete(tx);
    return isLocal ? 'local' : 'sync';
  }

  resetObservation() {
    this.txIds.clear();
    this.lastObservedTxId = -1;
  }

  clear() {
    this.resetObservation();
    this.pending.clear();
  }
}

const selectorsFor = (command: ExternalMetadataCommand<JsonObject>): FlockReadSelector[] => {
  if ('flockDocId' in command)
    return [
      { kind: 'key', key: ['ef', command.flockDocId] },
      { kind: 'key', key: ['efx', command.flockDocId] },
    ];
  const id = command.docId;
  if (command.kind === 'purge-doc')
    return [
      { kind: 'key', key: ['e', id] },
      { kind: 'key', key: ['ts', id] },
      ...DOC_BODY_PREFIXES.map((family) => ({ kind: 'prefix' as const, prefix: [family, id] })),
    ];
  if (command.kind === 'upsert-doc')
    return [
      { kind: 'key', key: ['e', id] },
      ...Object.keys(command.patch).map((field) => ({
        kind: 'key' as const,
        key: ['m', id, field],
      })),
    ];
  return [{ kind: 'key', key: ['e', id] }];
};

const live = (rows: FlockStateEntry[] | undefined) => rows?.find((row) => !row.deleted);

/** Ops implementing the loro-repo external command semantics against the read. */
function opsFor(
  command: ExternalMetadataCommand<JsonObject>,
  results: FlockStateEntry[][]
): FlockOp[] {
  const exists = live(results[0])?.value;
  const known = typeof exists === 'boolean';
  if ('docId' in command) {
    const id = command.docId;
    switch (command.kind) {
      case 'ensure-doc':
        return known ? [] : [{ op: 'put', key: ['e', id], value: true }];
      case 'delete-doc':
        return exists === false ? [] : [{ op: 'put', key: ['e', id], value: false }];
      case 'restore-doc':
        return exists === false ? [{ op: 'put', key: ['e', id], value: true }] : [];
      case 'purge-doc':
        return results.flatMap((rows) =>
          rows.filter((row) => !row.deleted).map((row) => ({ op: 'delete' as const, key: row.key }))
        );
      case 'upsert-doc': {
        const ops: FlockOp[] = known ? [] : [{ op: 'put', key: ['e', id], value: true }];
        Object.entries(command.patch).forEach(([field, value], index) => {
          const current = live(results[index + 1]);
          if (value === undefined) {
            if (current) ops.push({ op: 'delete', key: ['m', id, field] });
          } else {
            // Top-level undefined deletes the register. Nested optional fields must
            // follow JSON encoding before entering the native patch encoder.
            const encoded = JSON.stringify(value);
            if (!current || JSON.stringify(current.value) !== encoded) {
              ops.push({
                op: 'put',
                key: ['m', id, field],
                value: JSON.parse(encoded) as JsonValue,
              });
            }
          }
        });
        return ops;
      }
    }
  }
  const id = command.flockDocId;
  const expiry = live(results[1])?.value;
  switch (command.kind) {
    case 'ensure-flock': {
      const ops: FlockOp[] = known ? [] : [{ op: 'put', key: ['ef', id], value: true }];
      const next = command.expiresAtMs;
      if (
        next !== undefined &&
        Number.isFinite(next) &&
        next >= 0 &&
        !(typeof expiry === 'number' && expiry >= next)
      )
        ops.push({ op: 'put', key: ['efx', id], value: next });
      return ops;
    }
    case 'delete-flock':
      return exists === false ? [] : [{ op: 'put', key: ['ef', id], value: false }];
    case 'restore-flock':
      return exists === false ? [{ op: 'put', key: ['ef', id], value: true }] : [];
    case 'purge-flock':
      return results.flatMap((rows) =>
        rows.filter((row) => !row.deleted).map((row) => ({ op: 'delete' as const, key: row.key }))
      );
  }
}

/** Type-only loro-repo use keeps its WASM out of the Electron main bundle. */
const INCREMENTAL_CAPABILITY = 'loro-external-metadata-v2' as const;

/** Builds the caller's proven-non-commit error (loro-repo's class in the daemon). */
export type NotCommitted = (reason: string) => Error;

export interface NativeWorkspaceMeta extends IncrementalExternalMetadataAdapter<JsonObject> {
  /** One document's current row from the live projection (main's per-request read checks). */
  readDoc(docId: string): Promise<RepoDocMeta<JsonObject> | undefined>;
  /** One document's authoritative row read directly from SQLite with zero async observation lag. */
  readDocFresh(docId: string): Promise<RepoDocMeta<JsonObject> | undefined>;
  /** All document rows from the live projection (main's workspace search allow-list). */
  listDocs(): Promise<readonly RepoDocMeta<JsonObject>[]>;
  /** The whole Meta room as a Flock file, tombstones and clocks included (workspace bundles). */
  exportFile(): Promise<Uint8Array>;
  /** Merges a complete Meta Flock file by clock; resolves once this projection shows it. */
  importFile(file: Uint8Array): Promise<void>;
  /** Releases the shared observation once every listener has unsubscribed. */
  close(): Promise<void>;
}

/**
 * Workspace Meta over the process-wide native connection. One observation per
 * workspace feeds every listener (a LoroRepo in the daemon, or each window in
 * main). Reads are bounded key/prefix reads; writes are read-set conditional.
 */
export function createNativeWorkspaceMeta(
  client: RepoClient,
  namespace: string,
  notCommitted: NotCommitted
): NativeWorkspaceMeta {
  const projection = new Projection();
  const listeners = new Set<Listener>();
  let revision = 0;
  let closed = false;
  const closeController = new AbortController();
  let notifyClosed!: (error: Error) => void;
  const closedSignal = new Promise<never>((_resolve, reject) => {
    notifyClosed = reject;
  });
  closedSignal.catch(() => {});
  let observation: FlockObservation | undefined;
  let opening: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  /** Commits waiting for the first reload after a lost connection. */
  const reloadWaiters = new Set<{
    invalidated: boolean;
    resolve: () => void;
    reject: (error: unknown) => void;
  }>();
  const localCommits = new LocalCommitTracker();

  const assertOpen = () => {
    if (closed) throw new Error('native_meta_closed');
  };

  const raceClosed = <A>(work: Promise<A>): Promise<A> => {
    work.catch(() => {});
    return Promise.race([work, closedSignal]);
  };

  const emit = (update: IncrementalExternalMetadataUpdate<JsonObject>) => {
    for (const listener of listeners) {
      try {
        listener(update);
      } catch {}
    }
  };

  const start = () => {
    if (closed) return Promise.reject(new Error('native_meta_closed'));
    return (opening ??= (async () => {
      assertOpen();
      await raceClosed(
        client.createRoom(namespace, META_ROOM, nativeRoomEncryption(client, namespace))
      );
      assertOpen();
      await raceClosed(syncNativeColdRooms(client, namespace, [META_ROOM], { once: true }));
      assertOpen();
      const nextObservation = observeFlock(client, namespace, META_ROOM, [], (event) => {
        if (closed || observation !== nextObservation) return;
        if (event.kind === 'invalidated') {
          localCommits.resetObservation();
          for (const waiter of reloadWaiters) waiter.invalidated = true;
          return;
        }
        const docIds = new Set<string>();
        const flockIds = new Set<string>();
        if (event.kind === 'snapshot') {
          localCommits.resetObservation();
          projection.docs.clear();
          projection.flocks.clear();
        }
        projection.apply(event.entries, docIds, flockIds);
        revision += 1;
        if (event.kind === 'snapshot') {
          emit({ kind: 'snapshot', snapshot: projection.snapshot(revision), by: 'live' });
          for (const waiter of reloadWaiters)
            if (waiter.invalidated) {
              reloadWaiters.delete(waiter);
              waiter.resolve();
            }
          return;
        }
        const docs: RepoDocMeta<JsonObject>[] = [];
        const removedDocIds: string[] = [];
        for (const id of docIds) {
          const row = projection.docRow(id);
          if (row) docs.push(row);
          else removedDocIds.push(id);
          if (isNativeSessionDocId(id) && (!row || row.deleted)) {
            void client.deleteRoom(namespace, { kind: 'loro_doc', id }).catch(() => {});
          }
        }
        const flockDocs: RepoFlockDocMeta[] = [];
        const removedFlockDocIds: string[] = [];
        for (const id of flockIds) {
          const row = projection.flockRow(id);
          if (row) flockDocs.push(row);
          else removedFlockDocIds.push(id);
        }
        emit({
          kind: 'changes',
          changes: { revision, docs, flockDocs, removedDocIds, removedFlockDocIds },
          by: localCommits.classify(event.txId, docIds, flockIds),
        });
      });
      if (closed) {
        await nextObservation.release().catch(() => {});
        throw new Error('native_meta_closed');
      }
      observation = nextObservation;
      await raceClosed(nextObservation.ready);
      if (closed) {
        if (observation === nextObservation) observation = undefined;
        await nextObservation.release().catch(() => {});
        throw new Error('native_meta_closed');
      }
    })().catch((error: unknown) => {
      opening = undefined;
      const failed = observation;
      observation = undefined;
      void failed?.release().catch(() => {});
      throw error;
    }));
  };

  /** Nothing was sent: any failure here is a certain non-commit. */
  const beforeWrite = async <A>(work: () => Promise<A>): Promise<A> => {
    assertOpen();
    try {
      const result = await work();
      assertOpen();
      return result;
    } catch (error) {
      if (closed) throw new Error('native_meta_closed');
      throw notCommitted(error instanceof Error ? error.message : 'native_repo_unavailable');
    }
  };
  /**
   * A committed write is visible once the observation reaches its transaction, or,
   * after a lost connection, once the reload that follows has read the room again.
   */
  const whenCommitVisible = (txId: number) => {
    const current = observation;
    if (closed || !current) return Promise.reject(new Error('native_meta_closed'));
    let waiter!: {
      invalidated: boolean;
      resolve: () => void;
      reject: (error: unknown) => void;
    };
    const reloaded = new Promise<void>((resolve, reject) => {
      waiter = { invalidated: client.connectionState !== 'connected', resolve, reject };
      reloadWaiters.add(waiter);
    });
    const visible = current.whenVisible(txId);
    visible.catch(() => {});
    return Promise.race([visible, reloaded, closedSignal]).finally(() =>
      reloadWaiters.delete(waiter)
    );
  };
  const commit = async (command: ExternalMetadataCommand<JsonObject>) => {
    assertOpen();
    await beforeWrite(start);
    const selectors = selectorsFor(command);
    for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt++) {
      assertOpen();
      if (client.connectionState !== 'connected') throw notCommitted('native_repo_disconnected');
      const read = await beforeWrite(() =>
        raceClosed(client.flockReadMany(namespace, META_ROOM, selectors, READ_BUDGET))
      );
      const ops = opsFor(command, read.results);
      if (ops.length === 0) return { outcome: 'committed' as const, revision };
      const commitKey: PendingLocalKey =
        'docId' in command ? `doc:${command.docId}` : `flock:${command.flockDocId}`;
      let txId: number;
      try {
        txId = (
          await withNativeWriter(
            client,
            namespace,
            () => {
              assertOpen();
              return localCommits.trackCommit(commitKey, () =>
                client.flockBatchConditional(
                  namespace,
                  META_ROOM,
                  ops,
                  read.readSet,
                  nativeWriteOptions(client, namespace)
                )
              );
            },
            { signal: closeController.signal }
          )
        ).txId;
      } catch (error) {
        if (closed) throw new Error('native_meta_closed');
        if (error instanceof RepoRpcError && error.code === 'precondition_failed') continue;
        if (isHandingOff(error)) {
          await beforeWrite(() => raceClosed(nextConnection(client, HANDOFF_WAIT_MS)));
          continue;
        }
        throw error;
      }
      await whenCommitVisible(txId);
      if (
        !closed &&
        (command.kind === 'delete-doc' || command.kind === 'purge-doc') &&
        isNativeSessionDocId(command.docId)
      ) {
        await client.deleteRoom(namespace, { kind: 'loro_doc', id: command.docId }).catch(() => {});
      }
      return { outcome: 'committed' as const, revision };
    }
    throw notCommitted('native_meta_conflict');
  };

  return {
    capability: INCREMENTAL_CAPABILITY,
    async open(listener) {
      assertOpen();
      await start();
      assertOpen();
      listeners.add(listener);
      return {
        snapshot: projection.snapshot(revision),
        unsubscribe: () => {
          listeners.delete(listener);
        },
      };
    },
    async readDoc(docId) {
      assertOpen();
      await start();
      const current = observation;
      if (closed || !current) throw new Error('native_meta_closed');
      await raceClosed(current.ready);
      assertOpen();
      return projection.docRow(docId);
    },
    async readDocFresh(docId) {
      assertOpen();
      await start();
      assertOpen();
      const read = await raceClosed(
        client.flockReadMany(
          namespace,
          META_ROOM,
          [
            { kind: 'key', key: ['e', docId] },
            { kind: 'prefix', prefix: ['m', docId] },
          ],
          READ_BUDGET
        )
      );
      assertOpen();
      const single = new Projection();
      single.apply(read.results.flat(), new Set(), new Set());
      return single.docRow(docId);
    },
    async listDocs() {
      assertOpen();
      await start();
      const current = observation;
      if (closed || !current) throw new Error('native_meta_closed');
      await raceClosed(current.ready);
      assertOpen();
      return projection.snapshot(revision).docs;
    },
    async exportFile() {
      assertOpen();
      await start();
      assertOpen();
      const exported = await raceClosed(client.exportFlockRaw(namespace, META_ROOM));
      assertOpen();
      return exported.bytes;
    },
    async importFile(file) {
      assertOpen();
      await beforeWrite(start);
      assertOpen();
      let txId: number;
      try {
        txId = (
          await withNativeWriter(
            client,
            namespace,
            () => {
              assertOpen();
              return client.importRoomState(namespace, META_ROOM, {
                snapshot: file,
                ...nativeLocalImportOptions(client, namespace),
              });
            },
            { signal: closeController.signal }
          )
        ).txId;
      } catch (error) {
        if (closed) throw new Error('native_meta_closed');
        throw error;
      }
      assertOpen();
      await whenCommitVisible(txId);
    },
    commit,
    flush: async () => ({ outcome: 'committed' as const, revision }),
    close() {
      if (!closed) {
        closed = true;
        const error = new Error('native_meta_closed');
        closeController.abort(error);
        notifyClosed(error);
      }
      listeners.clear();
      localCommits.clear();
      for (const waiter of reloadWaiters) {
        reloadWaiters.delete(waiter);
        waiter.reject(new Error('native_meta_closed'));
      }
      const current = observation;
      observation = undefined;
      opening = undefined;
      if (current) {
        const release = current.release();
        closing = closing
          ? closing.then(
              () => release,
              () => release
            )
          : release;
      }
      return closing ?? Promise.resolve();
    },
  };
}
