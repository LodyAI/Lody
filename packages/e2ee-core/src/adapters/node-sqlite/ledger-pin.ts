import { Effect, Layer, Result } from 'effect';
import * as Bytes from '../../internal/foundation/bytes';
import { bytesEqual } from '../../internal/foundation/cbor';
import { keyId } from '../../internal/foundation/identifiers';
import { LocalStoreError } from '../../services/errors';
import { LedgerPinStore, type UpgradeHalt } from '../../services/ledger';
import { WorkspaceScope } from '../../services/workspace';
import { isSqliteCorruption, openSqliteStore, type SqliteFileOptions } from './store';

const APPLICATION_ID = 0x4c45504e;
const fail = (reason: LocalStoreError['reason']) =>
  new LocalStoreError({ store: 'LedgerPinStore', reason });

/**
 * {@link LedgerPinStore} in a dedicated SQLite file bound to the workspace
 * genesis. Every write is read back before it is reported as durable.
 *
 * @category Node SQLite adapters
 */
export const sqliteLedgerPinStore = (options: SqliteFileOptions) =>
  Layer.effect(
    LedgerPinStore,
    Effect.gen(function* () {
      const genesis = keyId((yield* WorkspaceScope).genesis.toBytes());
      const db = yield* openSqliteStore({
        ...options,
        applicationId: APPLICATION_ID,
        version: 1,
        error: fail,
        initialize(connection) {
          connection.exec(
            'CREATE TABLE ledger_pin(id INTEGER PRIMARY KEY CHECK(id=1),genesis TEXT NOT NULL,head BLOB CHECK(head IS NULL OR length(head)=32),count INTEGER)'
          );
          connection.prepare('INSERT INTO ledger_pin(id,genesis) VALUES(1,?)').run(genesis);
        },
        validate(connection) {
          const row = connection.prepare('SELECT genesis FROM ledger_pin WHERE id=1').get() as
            | { genesis: unknown }
            | undefined;
          if (row?.genesis !== genesis) throw fail('corrupt');
        },
      });
      // Additive, local-only metadata. A missing observation never starts a fresh window on a pinned reopen.
      const select = db.prepare('SELECT genesis,head,count FROM ledger_pin WHERE id=1');
      const decode = () => {
        const row = select.get() as { genesis: unknown; head: unknown; count: unknown } | undefined;
        if (!row || row.genesis !== genesis) throw fail('corrupt');
        if (row.head === null) {
          if (row.count !== null) throw fail('corrupt');
          return null;
        }
        if (
          !(row.head instanceof Uint8Array) ||
          typeof row.count !== 'number' ||
          !Number.isSafeInteger(row.count) ||
          row.count < 1
        )
          throw fail('corrupt');
        const head = Bytes.recordHash(row.head);
        if (Result.isFailure(head)) throw fail('corrupt');
        return { head: head.success, length: row.count };
      };
      const sql = <A>(work: () => A) =>
        Effect.try({
          try: work,
          catch: (error) =>
            error instanceof LocalStoreError
              ? error
              : fail(isSqliteCorruption(error) ? 'corrupt' : db.open ? 'storage' : 'closed'),
        });
      const observation = () => {
        decode();
        db.exec(
          'CREATE TABLE IF NOT EXISTS epoch_write_observations(id INTEGER PRIMARY KEY CHECK(id=1),blob BLOB NOT NULL)'
        );
        const row = db.prepare('SELECT blob FROM epoch_write_observations WHERE id=1').get() as
          | { blob: unknown }
          | undefined;
        if (!row) return null;
        if (!(row.blob instanceof Uint8Array) || row.blob.length > 1024 * 1024)
          throw fail('corrupt');
        return new Uint8Array(row.blob);
      };
      const haltRow = (row: { position: unknown; head: unknown }) => {
        const head = Bytes.recordHash(row.head);
        if (
          typeof row.position !== 'number' ||
          !Number.isSafeInteger(row.position) ||
          row.position < 0 ||
          Result.isFailure(head)
        )
          throw fail('corrupt');
        return { position: row.position, head: head.success };
      };
      /** Every recorded halt lives in `upgrade_halts`; a single-slot `upgrade_halt` row from
       * an earlier build is carried over once. */
      let haltTableReady = false;
      const haltTable = () => {
        decode();
        if (haltTableReady) return;
        db.exec(
          'CREATE TABLE IF NOT EXISTS upgrade_halts(position INTEGER NOT NULL,head BLOB NOT NULL CHECK(length(head)=32),PRIMARY KEY(position,head))'
        );
        const legacy = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='upgrade_halt'")
          .get();
        if (!legacy) return;
        const row = db.prepare('SELECT position,head FROM upgrade_halt WHERE id=1').get() as
          | { position: unknown; head: unknown }
          | undefined;
        if (row) {
          const halt = haltRow(row);
          db.prepare('INSERT OR IGNORE INTO upgrade_halts(position,head) VALUES(?,?)').run(
            halt.position,
            halt.head.toBytes()
          );
        }
        db.exec('DROP TABLE upgrade_halt');
      };
      /** Runs `work` in an immediate transaction after the halt table is current; the table
       * counts as current only once that transaction has committed. */
      const inHaltTransaction = <A>(work: () => A): A => {
        const result = db
          .transaction(() => {
            haltTable();
            return work();
          })
          .immediate();
        haltTableReady = true;
        return result;
      };
      const earliestHalt = () => {
        const row = db
          .prepare('SELECT position,head FROM upgrade_halts ORDER BY position,head LIMIT 1')
          .get() as { position: unknown; head: unknown } | undefined;
        return row ? haltRow(row) : null;
      };
      const holds = (halt: UpgradeHalt) =>
        db
          .prepare('SELECT 1 FROM upgrade_halts WHERE position=? AND head=?')
          .get(halt.position, halt.head.toBytes()) !== undefined;
      const checkedHalt = (halt: UpgradeHalt) => {
        if (!Number.isSafeInteger(halt.position) || halt.position < 0) throw fail('corrupt');
      };
      return LedgerPinStore.of({
        upgradeRequired: {
          read: () =>
            sql(() => {
              if (!haltTableReady) return inHaltTransaction(earliestHalt);
              decode();
              return earliestHalt();
            }),
          record: (halt) =>
            sql(() =>
              inHaltTransaction(() => {
                checkedHalt(halt);
                db.prepare('INSERT OR IGNORE INTO upgrade_halts(position,head) VALUES(?,?)').run(
                  halt.position,
                  halt.head.toBytes()
                );
                if (!holds(halt)) throw fail('corrupt');
              })
            ),
          clear: (halt) =>
            sql(() =>
              inHaltTransaction(() => {
                checkedHalt(halt);
                db.prepare('DELETE FROM upgrade_halts WHERE position=? AND head=?').run(
                  halt.position,
                  halt.head.toBytes()
                );
                if (holds(halt)) throw fail('corrupt');
              })
            ),
        },
        writeGrace: {
          read: () => sql(observation),
          compareAndSet: (expected, next) =>
            sql(() =>
              db
                .transaction(() => {
                  const current = observation();
                  if (
                    expected === null
                      ? current !== null
                      : current === null || !bytesEqual(current, expected)
                  )
                    return false;
                  if (!(next instanceof Uint8Array) || next.length > 1024 * 1024)
                    throw fail('corrupt');
                  db.prepare(
                    'INSERT INTO epoch_write_observations(id,blob) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET blob=excluded.blob'
                  ).run(next);
                  const saved = observation();
                  if (!saved || !bytesEqual(saved, next)) throw fail('corrupt');
                  return true;
                })
                .immediate()
            ),
        },
        read: () => sql(decode),
        write: (checkpoint) =>
          sql(() =>
            db
              .transaction(() => {
                const before = decode();
                if (
                  before &&
                  (checkpoint.length < before.length ||
                    (checkpoint.length === before.length && !checkpoint.head.equals(before.head)))
                )
                  throw fail('conflict');
                if (
                  db
                    .prepare('UPDATE ledger_pin SET head=?,count=? WHERE id=1')
                    .run(checkpoint.head.toBytes(), checkpoint.length).changes !== 1
                )
                  throw fail('corrupt');
                const saved = decode();
                if (
                  !saved ||
                  saved.length !== checkpoint.length ||
                  !saved.head.equals(checkpoint.head)
                )
                  throw fail('corrupt');
              })
              .immediate()
          ),
      });
    })
  );
