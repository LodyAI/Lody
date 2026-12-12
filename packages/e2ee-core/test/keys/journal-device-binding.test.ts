import { Effect, Exit, Layer, Scope } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  sqliteDistributionJournal,
  sqliteReceiveJournal,
  sqliteRepairJournal,
} from '@lody/e2ee-core/adapters/node-sqlite';
import { DeviceIdentity, WorkspaceScope } from '@lody/e2ee-core/services';
import { envelopeFixture } from './fixture';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

type Options = { path: string; mode: 'create' | 'open' };
const journals: {
  name: string;
  table: string;
  column: string;
  layer: (options: Options) => Layer.Layer<never, unknown, DeviceIdentity | WorkspaceScope>;
}[] = [
  {
    name: 'receive',
    table: 'receive_meta',
    column: 'recipient',
    layer: sqliteReceiveJournal as never,
  },
  {
    name: 'repair',
    table: 'repair_meta',
    column: 'recipient',
    layer: sqliteRepairJournal as never,
  },
  {
    name: 'distribution',
    table: 'distribution_meta',
    column: 'sender',
    layer: (options) => sqliteDistributionJournal({ ...options }) as never,
  },
];

describe('device-local sqlite journals bind deviceId(32), never the transport public key', () => {
  it.each(journals)('$name journal', async ({ table, column, layer }) => {
    const f = envelopeFixture();
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'e2ee-journal-')), 'journal.sqlite');
    dirs.push(path.dirname(file));
    const open = (mode: 'create' | 'open') =>
      Effect.runPromise(
        Effect.exit(
          Effect.scoped(
            Effect.gen(function* () {
              const scope = yield* Scope.Scope;
              yield* Layer.buildWithScope(
                layer({ path: file, mode }).pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      Layer.succeed(WorkspaceScope, { genesis: f.context.genesis }),
                      Layer.succeed(DeviceIdentity, {
                        signer: { publicKey: f.phone.publicKey },
                        ledgerSigner: f.phone.ledgerSigner,
                        encryptionKeyPair: {} as CryptoKeyPair,
                      })
                    )
                  )
                ),
                scope
              );
            })
          )
        )
      );
    expect(Exit.isSuccess(await open('create'))).toBe(true);
    const db = new Database(file);
    try {
      const row = db.prepare(`SELECT ${column} AS slot FROM ${table} WHERE id=1`).get() as {
        slot: string;
      };
      expect(row.slot).toBe(hex(f.phone.deviceId.toBytes()));
      expect(row.slot).not.toBe(hex(f.phone.publicKey.toBytes()));
      expect(Exit.isSuccess(await open('open'))).toBe(true);
      // Data written by the older format bound the transport key: refused as incompatible.
      db.prepare(`UPDATE ${table} SET ${column}=? WHERE id=1`).run(
        hex(f.phone.publicKey.toBytes())
      );
    } finally {
      db.close();
    }
    const reopened = await open('open');
    expect(Exit.isFailure(reopened)).toBe(true);
    if (Exit.isFailure(reopened)) expect(JSON.stringify(reopened.cause)).toContain('incompatible');
  });
});
