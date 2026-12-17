import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Result } from 'effect';
import { startDevServer } from '@loro-dev/sqlite-riverrun';
import { StreamsClient } from '@loro-dev/streams-client';
import { Bytes } from '@lody/e2ee-core';
import { deriveXWingPublicKey } from '@lody/e2ee-core/internal';
import {
  extendLedger,
  hashRecordBytes,
  prepareLedgerCommand,
  signLedgerRecord,
  verifyLedger,
  type LedgerView,
} from '@lody/e2ee-core/protocol';
import { frameLedgerRecord, parseLedgerAppend } from '@lody/e2ee-core/protocol';
import { expect } from 'vitest';
import {
  genesisBody,
  initialDeclaration,
  ordinaryBody,
  signRecord,
  testDevice,
} from '../../e2ee-core/test/ledger-devices';
const ok = Result.getOrThrow;
export const xwingPk = (n: number) =>
  ok(Bytes.encryptionPublicKey(deriveXWingPublicKey(new Uint8Array(32).fill(n))!));
/** Synthetic account and seeds, real ledger v2 signatures and public protocol codec. */
export function history(syntheticSigningSeed = 51) {
  const device = testDevice(syntheticSigningSeed, {
    encryptionSeed: syntheticSigningSeed === 51 ? 54 : syntheticSigningSeed,
  });
  const owner = Object.freeze({
    ...device.signer,
    ledgerSigner: device.ledgerSigner,
    deviceId: device.deviceId,
  });
  const genesis = signRecord(
    device,
    genesisBody(
      device,
      new Uint8Array(32).fill(52),
      new Uint8Array(16).fill(53),
      new Uint8Array(32).fill(55)
    )
  );
  const anchor = ok(Bytes.genesisHash(hashRecordBytes(genesis).toBytes()));
  const declaration = initialDeclaration(genesis, device);
  const rotate = signRecord(
    device,
    ordinaryBody(hashRecordBytes(declaration).toBytes(), device, [
      7,
      1,
      new Uint8Array(32).fill(56),
      new Uint8Array(72).fill(57),
    ])
  );
  const records = [genesis, declaration, rotate];
  const checkpoint = { head: hashRecordBytes(rotate), length: 3 };
  const view = ok(verifyLedger({ anchor, records, checkpoint }));
  return {
    genesis,
    declaration,
    anchor,
    rotate,
    records,
    checkpoint,
    view,
    owner,
    device,
    membership: ok(Bytes.membershipId(new Uint8Array(16).fill(53))),
  };
}
export async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'public-e2ee-lab-ledger-'));
  const server = await startDevServer({
    host: '127.0.0.1',
    port: 0,
    dbPath: join(dir, 'remote.sqlite'),
    protocol: 'http1',
  });
  const f = history();
  try {
    expect((await fetch(`${server.baseUrl}/ds/synthetic`, { method: 'PUT' })).ok).toBe(true);
    const sdk = new StreamsClient({
      url: `${server.baseUrl}/ds/synthetic/control`,
      retry: { maxAttempts: 1 },
    });
    expect((await sdk.create({ contentType: 'application/octet-stream' })).ok).toBe(true);
    for (const record of f.records)
      expect(
        (
          await sdk.append({
            part: { contentType: 'application/octet-stream', body: ok(frameLedgerRecord(record)) },
          })
        ).ok
      ).toBe(true);
    return {
      ...f,
      dir,
      server,
      sdk,
      path: join(dir, 'client.sqlite'),
      close: async () => {
        await server.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
export function options(
  f: Awaited<ReturnType<typeof fixture>>,
  mode: 'create' | 'open',
  stream = f.sdk
) {
  return {
    path: f.path,
    mode,
    genesis: f.anchor,
    genesisRecord: f.genesis,
    expected: mode === 'create' ? { head: hashRecordBytes(f.genesis), length: 1 } : f.checkpoint,
    budget: { maxRecords: 100, maxBytes: 1024 * 1024 },
    stream,
  };
}
/** What a host stores for one append: the record frame only; admission evidence is kept apart. */
export function recordOnly<T extends { readonly part: { readonly body: Uint8Array } }>(
  input: T
): T {
  const { record } = ok(parseLedgerAppend(input.part.body));
  return { ...input, part: { ...input.part, body: ok(frameLedgerRecord(record)) } };
}
/** The record an append request carries. */
export const appendedRecord = (input: { readonly part: { readonly body: Uint8Array } }) =>
  ok(parseLedgerAppend(input.part.body)).record;
/** Appends the mandatory position-1 `[9, [1, 2]]` declaration to a genesis-only view. */
export const withInitialDeclaration = (
  view: LedgerView,
  deviceId: Parameters<typeof prepareLedgerCommand>[1],
  ledgerSigner: Parameters<typeof signLedgerRecord>[1]
) =>
  Effect.gen(function* () {
    const record = yield* signLedgerRecord(
      ok(
        prepareLedgerCommand(view, deviceId, {
          _tag: 'DeclareCapabilities',
          capabilities: [1, 2],
        })
      ),
      ledgerSigner
    );
    return {
      record,
      view: ok(
        extendLedger(view, [record], { head: hashRecordBytes(record), length: view.length + 1 })
      ),
    };
  });
