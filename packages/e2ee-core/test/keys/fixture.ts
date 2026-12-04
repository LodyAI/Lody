import { Effect, Result } from 'effect';
import * as Public from '../../src/protocol';
import * as Envelopes from '@lody/e2ee-core/protocol';
import * as Ledger from '@lody/e2ee-core/protocol';
import * as EpochKeys from '@lody/e2ee-core/protocol';
import { type CborValue } from '../../src/internal/foundation/cbor';
import {
  admitDeviceOperation,
  genesisBody,
  ordinaryBody,
  signRecord,
  testDevice,
  type TestDevice,
} from '../ledger-devices';
import { concat } from '../../src/internal/foundation/concat';
import { createEncryptionHandle } from '../../src/internal/foundation/encryption-handle';
import vector from '../hpke-vector.json';
const v = vector.epoch;
const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'));
const ok = <A, E>(r: Result.Result<A, E>) => Result.getOrThrow(r);
export async function recipientPair(): Promise<CryptoKeyPair> {
  return ok(createEncryptionHandle(bytes(v.skR))).encryption;
}
export function envelopeFixture(
  kind: 0 | 1 | 2 = 0,
  org = 100,
  ownerUser: Uint8Array = new Uint8Array(32).fill(10)
) {
  // Ed25519 transport keys still sign envelopes; ledger records use the post-quantum key set.
  // Every device has its own X-Wing key: replay rejects any reused component key.
  const ed = (n: number, encryptionPublicKey?: Uint8Array) =>
    testDevice(n, encryptionPublicKey ? { encryptionPublicKey } : { encryptionSeed: n });
  const owner = testDevice(10, { encryptionSeed: org }),
    phone = ed(11, bytes(v.pkR));
  const secret = ok(Public.Bytes.epochKey(bytes(v.pt)));
  const dummy = ok(Public.Bytes.genesisHash(new Uint8Array(32).fill(1)));
  const commitment = ok(EpochKeys.commitEpochKey(dummy, 0, secret));
  const tag = (name: string, body: Uint8Array) =>
    concat([new TextEncoder().encode(`lody-e2ee/${name}\0`), body]);
  const member = new Uint8Array(16).fill(10);
  const records = [signRecord(owner, genesisBody(owner, ownerUser, member, commitment.toBytes()))];
  const genesis = ok(Public.Bytes.genesisHash(Ledger.hashRecordBytes(records[0]!).toBytes()));
  const view = () =>
    ok(
      Ledger.verifyLedger({
        anchor: genesis,
        records,
        checkpoint: {
          head: Ledger.hashRecordBytes(records[records.length - 1]!),
          length: records.length,
        },
      })
    );
  const signedAppend = (operation: CborValue, signer: TestDevice) =>
    records.push(
      signRecord(
        signer,
        ordinaryBody(
          Ledger.hashRecordBytes(records[records.length - 1]!).toBytes(),
          signer,
          operation
        )
      )
    );
  // Incrementally extended view, used only to compute due checkpoint digests.
  let digestView: { view: Ledger.LedgerView; length: number } | undefined;
  const currentDigest = () => {
    const head = Ledger.hashRecordBytes(records[records.length - 1]!);
    const next = digestView
      ? ok(
          Ledger.extendLedger(digestView.view, records.slice(digestView.length), {
            head,
            length: records.length,
          })
        )
      : view();
    digestView = { view: next, length: records.length };
    return ok(Ledger.checkpointDigestOfView(next)).toBytes();
  };
  // Like every writer, the fixture first appends the checkpoint due at position 129·k.
  const append = (operation: CborValue, signer: TestDevice = owner) => {
    if (Ledger.isCheckpointPosition(records.length))
      signedAppend([13, records.length - 1, currentDigest()], owner);
    return signedAppend(operation, signer);
  };
  const machineId = new TextEncoder().encode('fixture-machine');
  append(
    admitDeviceOperation(phone, {
      genesis: genesis.toBytes(),
      membershipId: member,
      kind: kind === 0 ? 'personal' : kind === 1 ? 'machine' : 'recovery',
      ...(kind === 1 ? { machineId, replaces: null } : {}),
    })
  );
  const envelopeContext: Envelopes.EpochEnvelopeContext = {
    genesis,
    epoch: ok(Public.Bytes.epochNumber(0)),
    sender: owner.publicKey,
    recipient: phone.publicKey,
  };
  const ledger = () => Effect.sync(view);
  const prepare = (lookup = ledger) =>
    Envelopes.prepareEpochEnvelope({
      context: envelopeContext,
      key: secret,
      signer: owner.signer,
      ledger: lookup,
    });
  const resign = (frame: Uint8Array) => {
    const unsigned = frame.subarray(0, -64);
    return concat([unsigned, owner.signBytes(tag('epoch-env/v2', unsigned))]);
  };
  return {
    owner,
    phone,
    ed,
    secret,
    view,
    append,
    context: envelopeContext,
    ledger,
    prepare,
    resign,
    genesisRecord: new Uint8Array(records[0]!),
    records: () => records.map((record) => new Uint8Array(record)),
  };
}
