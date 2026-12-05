import { Effect, Layer } from 'effect';
import { bytesEqual, MAX_FEED_ORIGIN_BYTES } from '../../internal/foundation/cbor';
import { LocalStoreError } from '../../services/errors';
import { LedgerFeedStore, type LedgerFeedTail } from '../../services/stores';
import { WorkspaceScope } from '../../services/workspace';
import { openSqliteStore, type SqliteFileOptions } from './store';

const APPLICATION_ID = 0x4c454633;
const MAX_ORIGIN_BYTES = MAX_FEED_ORIGIN_BYTES;
const fail = (reason: LocalStoreError['reason']) =>
  new LocalStoreError({ store: 'LedgerFeedStore', reason });
const metaTable = (name: string) =>
  `CREATE TABLE ${name}(id INTEGER PRIMARY KEY CHECK(id=1),genesis BLOB NOT NULL CHECK(length(genesis)=32),origin BLOB CHECK(origin IS NULL OR length(origin) BETWEEN 1 AND ${MAX_ORIGIN_BYTES}),origin_count INTEGER,head BLOB,count INTEGER,offset TEXT,bootstrap INTEGER,bytes INTEGER)`;
const sameTail = (a: LedgerFeedTail, b: LedgerFeedTail) =>
  bytesEqual(a.head, b.head) &&
  a.count === b.count &&
  a.offset === b.offset &&
  a.bootstrap === b.bootstrap &&
  a.bytes === b.bytes;

/**
 * {@link LedgerFeedStore} in a dedicated SQLite file bound to one workspace.
 *
 * @category Node SQLite adapters
 */
export const sqliteLedgerFeedStore = (options: SqliteFileOptions) =>
  Layer.effect(
    LedgerFeedStore,
    Effect.gen(function* () {
      const genesis = (yield* WorkspaceScope).genesis.toBytes();
      const db = yield* openSqliteStore({
        ...options,
        applicationId: APPLICATION_ID,
        version: 1,
        error: fail,
        initialize(connection) {
          connection.exec(`${metaTable('feed_meta')};
            CREATE TABLE feed_records(position INTEGER PRIMARY KEY,record BLOB NOT NULL CHECK(length(record) BETWEEN 1 AND 8192));`);
          connection.prepare('INSERT INTO feed_meta(id,genesis) VALUES(1,?)').run(genesis);
        },
        validate(connection) {
          const row = connection.prepare('SELECT genesis FROM feed_meta WHERE id=1').get() as
            | { genesis?: unknown }
            | undefined;
          if (!(row?.genesis instanceof Uint8Array) || !bytesEqual(row.genesis, genesis))
            throw fail('corrupt');
          // Widen only the old local byte constraint. Originals, layout and pins stay unchanged.
          const schema = connection
            .prepare("SELECT sql FROM sqlite_schema WHERE name='feed_meta' AND type='table'")
            .get() as { sql?: string } | undefined;
          if (
            schema?.sql?.includes('BETWEEN 1 AND 16777216') ||
            schema?.sql?.includes('BETWEEN 1 AND 67108864')
          )
            connection
              .transaction(() => {
                connection.exec(`${metaTable('feed_meta_expanded')};
              INSERT INTO feed_meta_expanded SELECT * FROM feed_meta;
              DROP TABLE feed_meta;
              ALTER TABLE feed_meta_expanded RENAME TO feed_meta;`);
              })
              .immediate();
        },
      });
      const sql = <A>(work: () => A) =>
        Effect.try({
          try: work,
          catch: (error) =>
            error instanceof LocalStoreError ? error : fail(db.open ? 'storage' : 'closed'),
        });
      const metaHeader = () => {
        const row = db
          .prepare(
            'SELECT genesis,length(origin) AS origin_len,origin_count,head,count,offset,bootstrap,bytes FROM feed_meta WHERE id=1'
          )
          .get() as Record<string, unknown> | undefined;
        if (!row || !(row.genesis instanceof Uint8Array) || !bytesEqual(row.genesis, genesis))
          throw fail('corrupt');
        if (row.origin_len === null) return null;
        if (
          typeof row.origin_len !== 'number' ||
          row.origin_len < 1 ||
          typeof row.origin_count !== 'number' ||
          !(row.head instanceof Uint8Array) ||
          typeof row.count !== 'number' ||
          typeof row.offset !== 'string' ||
          (row.bootstrap !== 0 && row.bootstrap !== 1) ||
          typeof row.bytes !== 'number'
        )
          throw fail('corrupt');
        return {
          originLength: row.origin_len,
          originCount: row.origin_count,
          tail: {
            head: new Uint8Array(row.head),
            count: row.count,
            offset: row.offset,
            bootstrap: row.bootstrap === 1,
            bytes: row.bytes,
          } satisfies LedgerFeedTail,
        };
      };
      const meta = (maxBytes?: number) => {
        const row = db
          .prepare(
            'SELECT genesis,origin,origin_count,head,count,offset,bootstrap,bytes FROM feed_meta WHERE id=1'
          )
          .get() as Record<string, unknown> | undefined;
        if (!row || !(row.genesis instanceof Uint8Array) || !bytesEqual(row.genesis, genesis))
          throw fail('corrupt');
        if (row.origin === null) return null;
        if (
          !(row.origin instanceof Uint8Array) ||
          typeof row.origin_count !== 'number' ||
          !(row.head instanceof Uint8Array) ||
          typeof row.count !== 'number' ||
          typeof row.offset !== 'string' ||
          (row.bootstrap !== 0 && row.bootstrap !== 1) ||
          typeof row.bytes !== 'number'
        )
          throw fail('corrupt');
        if (maxBytes !== undefined && (row.origin.byteLength > maxBytes || row.bytes > maxBytes))
          throw fail('capacity');
        return {
          origin: new Uint8Array(row.origin),
          originCount: row.origin_count,
          tail: {
            head: new Uint8Array(row.head),
            count: row.count,
            offset: row.offset,
            bootstrap: row.bootstrap === 1,
            bytes: row.bytes,
          } satisfies LedgerFeedTail,
        };
      };
      const writeTail = (tail: LedgerFeedTail) =>
        db
          .prepare('UPDATE feed_meta SET head=?,count=?,offset=?,bootstrap=?,bytes=? WHERE id=1')
          .run(tail.head, tail.count, tail.offset, tail.bootstrap ? 1 : 0, tail.bytes);
      return LedgerFeedStore.of({
        load: (maxRecords, maxBytes) =>
          sql(() =>
            db
              .transaction(() => {
                if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1))
                  throw fail('capacity');
                const header = metaHeader();
                if (!header) return null;
                if (header.tail.count - header.originCount > maxRecords) throw fail('capacity');
                if (
                  maxBytes !== undefined &&
                  (header.originLength > maxBytes || header.tail.bytes > maxBytes)
                )
                  throw fail('capacity');
                const stored = meta(maxBytes);
                if (!stored) return null;
                const rows = db
                  .prepare('SELECT position,record FROM feed_records ORDER BY position LIMIT ?')
                  .all(maxRecords + 1) as { position: unknown; record: unknown }[];
                let totalBytes = stored.origin.byteLength;
                const records = rows.map((row, index) => {
                  if (
                    row.position !== stored.originCount + index + 1 ||
                    !(row.record instanceof Uint8Array)
                  )
                    throw fail('corrupt');
                  totalBytes += row.record.byteLength;
                  if (maxBytes !== undefined && totalBytes > maxBytes) throw fail('capacity');
                  return new Uint8Array(row.record);
                });
                return { ...stored, records };
              })
              .deferred()
          ),
        tail: () => sql(() => metaHeader()?.tail ?? null),
        recordAt: (count) =>
          sql(() =>
            db
              .transaction(() => {
                const stored = metaHeader();
                if (
                  !stored ||
                  !Number.isSafeInteger(count) ||
                  count <= stored.originCount ||
                  count > stored.tail.count
                )
                  return null;
                const row = db
                  .prepare('SELECT record FROM feed_records WHERE position=?')
                  .get(count) as { record?: unknown } | undefined;
                if (!(row?.record instanceof Uint8Array)) throw fail('corrupt');
                return new Uint8Array(row.record);
              })
              .deferred()
          ),
        initialize: (origin, originCount, tail) =>
          sql(() =>
            db
              .transaction(() => {
                if (metaHeader()) throw fail('conflict');
                db.prepare('UPDATE feed_meta SET origin=?,origin_count=? WHERE id=1').run(
                  origin,
                  originCount
                );
                writeTail(tail);
                const stored = meta();
                if (
                  !stored ||
                  !bytesEqual(stored.origin, origin) ||
                  stored.originCount !== originCount ||
                  !sameTail(stored.tail, tail)
                )
                  throw fail('corrupt');
              })
              .immediate()
          ),
        rebuild: (expected, origin, originCount, tail) =>
          sql(() =>
            db
              .transaction(() => {
                const stored = meta();
                if (!stored || !sameTail(stored.tail, expected)) throw fail('conflict');
                if (
                  !(origin instanceof Uint8Array) ||
                  origin.length < 1 ||
                  origin.length > MAX_ORIGIN_BYTES ||
                  originCount !== tail.count ||
                  tail.count < expected.count ||
                  tail.bootstrap ||
                  tail.bytes !== origin.length ||
                  (tail.count === expected.count && !bytesEqual(tail.head, expected.head))
                )
                  throw fail('corrupt');
                db.prepare('UPDATE feed_meta SET origin=?,origin_count=? WHERE id=1').run(
                  origin,
                  originCount
                );
                db.prepare('DELETE FROM feed_records').run();
                writeTail(tail);
                const after = meta();
                if (
                  !after ||
                  !bytesEqual(after.origin, origin) ||
                  after.originCount !== originCount ||
                  !sameTail(after.tail, tail) ||
                  db.prepare('SELECT 1 FROM feed_records LIMIT 1').get()
                )
                  throw fail('corrupt');
              })
              .immediate()
          ),
        rebase: (expected, origin, originCount, tail) =>
          sql(() =>
            db
              .transaction(() => {
                const stored = meta();
                if (!stored || !sameTail(stored.tail, expected)) throw fail('conflict');
                if (
                  !(origin instanceof Uint8Array) ||
                  origin.length < 1 ||
                  origin.length > MAX_ORIGIN_BYTES ||
                  originCount !== expected.count ||
                  tail.count !== originCount ||
                  tail.bootstrap ||
                  tail.offset !== expected.offset ||
                  !bytesEqual(tail.head, expected.head) ||
                  tail.bytes !== origin.length
                )
                  throw fail('corrupt');
                const rows = db
                  .prepare('SELECT position,record FROM feed_records ORDER BY position')
                  .all() as { position: unknown; record: unknown }[];
                let bytes = stored.origin.length;
                if (rows.length !== expected.count - stored.originCount) throw fail('corrupt');
                rows.forEach((row, index) => {
                  if (
                    row.position !== stored.originCount + index + 1 ||
                    !(row.record instanceof Uint8Array) ||
                    row.record.length < 1 ||
                    row.record.length > 8192
                  )
                    throw fail('corrupt');
                  bytes += row.record.length;
                });
                if (bytes !== expected.bytes) throw fail('corrupt');
                db.prepare('UPDATE feed_meta SET origin=?,origin_count=? WHERE id=1').run(
                  origin,
                  originCount
                );
                db.prepare('DELETE FROM feed_records WHERE position<=?').run(originCount);
                writeTail(tail);
                const after = meta();
                if (
                  !after ||
                  !bytesEqual(after.origin, origin) ||
                  after.originCount !== originCount ||
                  !sameTail(after.tail, tail) ||
                  db.prepare('SELECT 1 FROM feed_records LIMIT 1').get()
                )
                  throw fail('corrupt');
              })
              .immediate()
          ),
        append: (expected, records, next) =>
          sql(() =>
            db
              .transaction(() => {
                const stored = metaHeader();
                if (!stored || !sameTail(stored.tail, expected)) throw fail('conflict');
                const insert = db.prepare('INSERT INTO feed_records(position,record) VALUES(?,?)');
                const first = expected.count + 1;
                records.forEach((record, index) => {
                  if (insert.run(first + index, record).changes !== 1) throw fail('corrupt');
                });
                if (writeTail(next).changes !== 1) throw fail('corrupt');
                const after = meta();
                if (!after || !sameTail(after.tail, next)) throw fail('corrupt');
                // Read back only the originals written by this transaction.
                const read = db.prepare('SELECT record FROM feed_records WHERE position=?');
                records.forEach((record, index) => {
                  const row = read.get(first + index) as { record?: unknown } | undefined;
                  if (!(row?.record instanceof Uint8Array) || !bytesEqual(row.record, record))
                    throw fail('corrupt');
                });
              })
              .immediate()
          ),
      });
    })
  );
