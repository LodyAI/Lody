import { Effect, Layer, Result } from 'effect';
import * as Bytes from '../../internal/foundation/bytes';
import { bytesEqual } from '../../internal/foundation/cbor';
import { keyId } from '../../internal/foundation/identifiers';
import { LocalStoreError } from '../../services/errors';
import { LedgerPinStore } from '../../services/ledger';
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
      const upgradeStop = () => {
        decode();
        db.exec(
          'CREATE TABLE IF NOT EXISTS upgrade_required(id INTEGER PRIMARY KEY CHECK(id=1),position INTEGER NOT NULL)'
        );
        const row = db.prepare('SELECT position FROM upgrade_required WHERE id=1').get() as
          | { position: unknown }
          | undefined;
        if (!row) return null;
        if (
          typeof row.position !== 'number' ||
          !Number.isSafeInteger(row.position) ||
          row.position < 1
        )
          throw fail('corrupt');
        return row.position;
      };
      // Every record/clear goes through this instance, so a read once per open suffices.
      let knownStop: number | null | undefined;
      return LedgerPinStore.of({
        upgradeRequired: {
          read: () =>
            knownStop !== undefined
              ? Effect.succeed(knownStop)
              : sql(upgradeStop).pipe(
                  Effect.tap((stop) =>
                    Effect.sync(() => {
                      knownStop = stop;
                    })
                  )
                ),
          record: (position) =>
            sql(() =>
              db
                .transaction(() => {
                  if (!Number.isSafeInteger(position) || position < 1) throw fail('corrupt');
                  const before = upgradeStop();
                  if (before !== null && before <= position) return;
                  db.prepare(
                    'INSERT INTO upgrade_required(id,position) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET position=excluded.position'
                  ).run(position);
                  if (upgradeStop() !== position) throw fail('corrupt');
                })
                .immediate()
            ).pipe(Effect.ensuring(Effect.sync(() => (knownStop = undefined)))),
          clear: () =>
            sql(() =>
              db
                .transaction(() => {
                  upgradeStop();
                  db.prepare('DELETE FROM upgrade_required WHERE id=1').run();
                  if (upgradeStop() !== null) throw fail('corrupt');
                })
                .immediate()
            ).pipe(Effect.ensuring(Effect.sync(() => (knownStop = undefined)))),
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
