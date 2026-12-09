import { readFileSync } from 'node:fs';
import { Effect, Result } from 'effect';
import { Bytes } from '@lody/e2ee-core';
import { importDevice } from '../src/platform/device';
import { openLabExistingWorkspace } from '../src/platform/workspace-session';
import { testDevice } from '../../e2ee-core/test/ledger-devices';
// Private synthetic harness input and pinned seed, not exported product custody.
const input = JSON.parse(readFileSync(process.argv[2]!, 'utf8'));
const ok = Result.getOrThrow;
const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'));
const endpoint = { head: ok(Bytes.recordHash(bytes(input.head))), length: input.length };
const output = await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureDevice = testDevice(51, { encryptionSeed: 54 });
      const signer = input.device
        ? yield* importDevice(input.device)
        : { ...fixtureDevice.signer, ledgerSigner: fixtureDevice.ledgerSigner };
      const session = yield* openLabExistingWorkspace({
        baseUrl: input.baseUrl,
        path: input.path,
        journalPath: input.journalPath,
        mode: 'open',
        genesis: ok(Bytes.genesisHash(bytes(input.anchor))),
        expected: endpoint,
        checkpoint: () => Effect.succeed(endpoint),
        budget: { maxRecords: 100, maxBytes: 1024 * 1024 },
        signer,
      });
      const current = yield* session.control.current();
      const result = yield* session.control.resume();
      return {
        length: current.view.length,
        head: Buffer.from(current.view.head.toBytes()).toString('hex'),
        offset: current.offset,
        pending: result !== null,
        ...(input.device
          ? { device: Buffer.from(signer.publicKey.toBytes()).toString('hex') }
          : {}),
      };
    })
  )
);
process.stdout.write(JSON.stringify(output));
