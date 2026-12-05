import { readFileSync } from 'node:fs';
import { Effect, Result } from 'effect';
import { Bytes } from '@lody/e2ee-core';
import { makeSqliteProtectedEpochKeys } from '@lody/e2ee-core/internal';
import { RECORD_SIGNATURE_CONTEXT, commitEpochKey } from '@lody/e2ee-core/protocol';
import { importDevice } from '../src/platform/device';
import { makeLabEpochStagingRemote } from '../src/platform/epoch-staging-http';
import { openLabExistingWorkspace } from '../src/platform/workspace-session';
import { labSyntheticProtector } from '../src/platform/synthetic-protection';
// Private synthetic harness input: a fresh process resumes the retained tag 16 original.
const input = JSON.parse(readFileSync(process.argv[2]!, 'utf8'));
const ok = Result.getOrThrow;
const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'));
const hex = (value: Uint8Array) => Buffer.from(value).toString('hex');
const tip = (value: { head: string; length: number }) => ({
  head: ok(Bytes.recordHash(bytes(value.head))),
  length: value.length,
});
const genesis = ok(Bytes.genesisHash(bytes(input.anchor)));
const output = await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const device = yield* importDevice(input.device);
      let recordSignatures = 0;
      const signer = {
        publicKey: device.publicKey,
        sign: device.sign.bind(device),
        ledgerSigner: {
          ...device.ledgerSigner,
          signControl: (context: Uint8Array, message: Uint8Array) =>
            Effect.suspend(() => {
              if (Buffer.from(context).equals(Buffer.from(RECORD_SIGNATURE_CONTEXT)))
                recordSignatures++;
              return device.ledgerSigner.signControl(context, message);
            }),
        },
      };
      const endpoint = tip(input.endpoint);
      const session = yield* openLabExistingWorkspace({
        baseUrl: input.baseUrl,
        path: input.path,
        journalPath: input.journalPath,
        mode: 'open',
        genesis,
        expected: tip(input.expected),
        checkpoint: () => Effect.succeed(endpoint),
        budget: { maxRecords: 100, maxBytes: 1024 * 1024 },
        signer,
      });
      const ledger = () => session.control.refresh().pipe(Effect.map((current) => current.view));
      const installed = yield* makeSqliteProtectedEpochKeys({
        path: input.keysPath,
        mode: 'open',
        genesis,
        recipient: device.publicKey,
        ledger,
        protector: labSyntheticProtector,
      });
      const staging = yield* makeLabEpochStagingRemote({
        url: session.identity.url.replace(/key-mailbox$/, 'epoch-staging'),
        fetch: session.identity.fetch,
      });
      const rotation = yield* session.control.makeEpochRotation({
        path: input.candidatePath,
        mode: 'open',
        installed,
        protector: labSyntheticProtector,
        staging,
      });
      const result = yield* rotation.resume();
      if (!result) throw new Error('missing retained rotation');
      yield* rotation.acknowledge(result);
      const view = yield* ledger();
      const state = view.inspectState();
      const key = yield* installed.read(result.epoch);
      return {
        outcome: result.outcome,
        epoch: result.epoch,
        record: hex(result.record),
        recordSignatures,
        length: view.length,
        ledgerEpoch: state.epoch.number,
        rotationRequired: state.epoch.rotationRequired,
        cloudMachines: [...state.cloudMachines.values()].map((machine) => machine.machineId),
        installedMatchesCommitment: ok(commitEpochKey(genesis, result.epoch, key)).equals(
          state.epoch.keyCommitment
        ),
        empty: (yield* rotation.resume()) === null,
      };
    })
  )
);
process.stdout.write(JSON.stringify(output));
