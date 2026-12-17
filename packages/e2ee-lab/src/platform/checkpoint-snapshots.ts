import { openSqliteStore } from '@lody/e2ee-core/internal';
import { Data, Effect, Result, Schema } from 'effect';
import { Bytes } from '@lody/e2ee-core';
import type { SnapshotArchive } from '@lody/e2ee-core/host';

/** A snapshot route outcome; `code` matches `[a-z0-9_-]{1,64}` (packages/cloud-api). */
export class LabCheckpointSnapshotError extends Data.TaggedError('LabCheckpointSnapshotError')<{
  readonly status: 400 | 401 | 403 | 404 | 500 | 503;
  readonly code: string;
}> {}
const fail = (status: LabCheckpointSnapshotError['status'], code: string) =>
  new LabCheckpointSnapshotError({ status, code });

/** The exact bytes and status a snapshot route writes. */
export class LabSnapshotReply extends Data.TaggedClass('LabSnapshotReply')<{
  readonly status: number;
  readonly contentType: string;
  readonly body: Uint8Array;
}> {}
export const labSnapshotRefusal = (error: LabCheckpointSnapshotError) =>
  new LabSnapshotReply({
    status: error.status,
    contentType: 'application/json',
    body: new TextEncoder().encode(JSON.stringify({ code: error.code })),
  });

const chunkMax = 2_097_152;
const Entry = Schema.Struct({
  position: Schema.Number,
  manifest: Schema.Uint8Array,
  chunks: Schema.Number,
});
const Chunk = Schema.Struct({ chunk: Schema.Uint8Array });

/** Host-built checkpoint snapshots keyed by `(genesis, stateDigest)`, stored before the
 * checkpoint's CAS. A row grants nothing: routes still check that the committed checkpoint
 * carries the digest, and joiners verify the bytes against the checkpoint they pinned. */
export const makeLabCheckpointSnapshots = Effect.fnUntraced(function* (input: {
  readonly path: string;
  readonly mode: 'create' | 'open' | 'create-or-open';
}) {
  const db = yield* openSqliteStore({
    path: input.path,
    mode: input.mode,
    applicationId: 0x4c45434b,
    version: 1,
    error: (code) => fail(500, code),
    initialize: (connection) =>
      connection.exec(`CREATE TABLE checkpoint_snapshots(
        genesis BLOB NOT NULL CHECK(length(genesis)=32),
        state_digest BLOB NOT NULL CHECK(length(state_digest)=32),
        position INTEGER NOT NULL CHECK(position>0 AND position%129=0),
        manifest BLOB NOT NULL CHECK(length(manifest)>0),
        chunks INTEGER NOT NULL CHECK(chunks>0),
        PRIMARY KEY(genesis,state_digest)) STRICT;
      CREATE TABLE checkpoint_snapshot_chunks(
        genesis BLOB NOT NULL, state_digest BLOB NOT NULL,
        chunk_index INTEGER NOT NULL CHECK(chunk_index>=0),
        chunk BLOB NOT NULL CHECK(length(chunk) BETWEEN 1 AND ${chunkMax}),
        PRIMARY KEY(genesis,state_digest,chunk_index)) STRICT;`),
  });
  const sql = <A>(work: () => A) =>
    Effect.try({
      try: work,
      catch: (error) =>
        error instanceof LabCheckpointSnapshotError ? error : fail(500, 'storage'),
    });
  const key = (genesis: Bytes.GenesisHash, digest: Uint8Array) =>
    [Buffer.from(genesis.toBytes()), Buffer.from(digest)] as const;
  const entry = (genesis: Bytes.GenesisHash, digest: Uint8Array) => {
    const raw = db
      .prepare(
        'SELECT position,manifest,chunks FROM checkpoint_snapshots WHERE genesis=? AND state_digest=?'
      )
      .get(...key(genesis, digest));
    if (!raw) return undefined;
    const row = Schema.decodeUnknownResult(Entry)(raw);
    if (Result.isFailure(row)) throw fail(500, 'corrupt');
    return row.success;
  };
  const chunk = (genesis: Bytes.GenesisHash, digest: Uint8Array, index: number) => {
    const raw = db
      .prepare(
        'SELECT chunk FROM checkpoint_snapshot_chunks WHERE genesis=? AND state_digest=? AND chunk_index=?'
      )
      .get(...key(genesis, digest), index);
    if (!raw) return undefined;
    const row = Schema.decodeUnknownResult(Chunk)(raw);
    if (Result.isFailure(row)) throw fail(500, 'corrupt');
    return new Uint8Array(row.success.chunk);
  };
  const same = (a: Uint8Array | undefined, b: Uint8Array) =>
    a !== undefined && Buffer.from(a).equals(Buffer.from(b));
  return Object.freeze({
    /** Durably stores an archive, or confirms the identical one is already stored. */
    store: (genesis: Bytes.GenesisHash, archive: SnapshotArchive) =>
      Effect.gen(function* () {
        const anchor = yield* Effect.fromResult(Bytes.genesisHash(genesis.toBytes())).pipe(
          Effect.mapError(() => fail(400, 'invalid'))
        );
        const digest = new Uint8Array(archive.stateDigest),
          manifest = new Uint8Array(archive.manifestBytes),
          position = archive.checkpointPosition,
          chunks = archive.chunks.map((part) => new Uint8Array(part));
        if (
          digest.length !== 32 ||
          !chunks.length ||
          chunks.some((part) => part.length < 1 || part.length > chunkMax)
        )
          return yield* fail(400, 'invalid');
        return yield* sql(() =>
          db
            .transaction(() => {
              db.prepare('INSERT OR IGNORE INTO checkpoint_snapshots VALUES(?,?,?,?,?)').run(
                ...key(anchor, digest),
                position,
                Buffer.from(manifest),
                chunks.length
              );
              const insert = db.prepare(
                'INSERT OR IGNORE INTO checkpoint_snapshot_chunks VALUES(?,?,?,?)'
              );
              chunks.forEach((part, index) =>
                insert.run(...key(anchor, digest), index, Buffer.from(part))
              );
              const saved = entry(anchor, digest);
              if (
                saved?.position !== position ||
                saved.chunks !== chunks.length ||
                !same(saved.manifest, manifest) ||
                chunks.some((part, index) => !same(chunk(anchor, digest, index), part))
              )
                throw fail(500, 'conflict');
            })
            .immediate()
        );
      }),
    /** The stored manifest, position and chunk count, or `undefined`. */
    get: (genesis: Bytes.GenesisHash, digest: Uint8Array) =>
      sql(() => {
        const saved = entry(genesis, digest);
        return saved && { ...saved, manifest: new Uint8Array(saved.manifest) };
      }),
    chunk: (genesis: Bytes.GenesisHash, digest: Uint8Array, index: number) =>
      sql(() => chunk(genesis, digest, index)),
  });
});
export type LabCheckpointSnapshots = Effect.Success<ReturnType<typeof makeLabCheckpointSnapshots>>;
