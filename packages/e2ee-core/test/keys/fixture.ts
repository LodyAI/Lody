import { Effect, Result } from 'effect';
import type { DeviceKeySigner } from '../../src/internal/crypto/device-signer';
import * as Public from '../../src/protocol';
import * as Envelopes from '@lody/e2ee-core/protocol';
import * as Ledger from '@lody/e2ee-core/protocol';
import * as EpochKeys from '@lody/e2ee-core/protocol';
import { type CborValue } from '../../src/internal/foundation/cbor';
import {
  admitDeviceOperation,
  genesisBody,
  initialDeclaration,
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
  const ed = (n: number, encryptionPublicKey?: Uint8Array) =>
    testDevice(n, encryptionPublicKey ? { encryptionPublicKey } : { encryptionSeed: n });
  const owner = testDevice(10, { encryptionSeed: org }),
    phone = ed(11, bytes(v.pkR));
  const secret = ok(Public.Bytes.epochKey(bytes(v.pt)));
  const dummy = ok(Public.Bytes.genesisHash(new Uint8Array(32).fill(1)));
  const commitment = ok(EpochKeys.commitEpochKey(dummy, 0, secret));
  const member = new Uint8Array(16).fill(10);
  const genesisRecord = signRecord(
    owner,
    genesisBody(owner, ownerUser, member, commitment.toBytes())
  );
  const records = [genesisRecord, initialDeclaration(genesisRecord, owner)];
  const genesis = ok(Public.Bytes.genesisHash(Ledger.hashRecordBytes(records[0]!).toBytes()));
  let cachedView: Ledger.LedgerView | undefined;
  const view = () => {
    const head = Ledger.hashRecordBytes(records[records.length - 1]!);
    if (
      cachedView &&
      records.length >= cachedView.length &&
      Ledger.hashRecordBytes(records[cachedView.length - 1]!).equals(cachedView.head)
    ) {
      cachedView =
        records.length === cachedView.length
          ? cachedView
          : ok(
              Ledger.extendLedger(cachedView, records.slice(cachedView.length), {
                head,
                length: records.length,
              })
            );
      return cachedView;
    }
    cachedView = ok(
      Ledger.verifyLedger({
        anchor: genesis,
        records,
        checkpoint: { head, length: records.length },
      })
    );
    return cachedView;
  };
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
  const currentDigest = () => ok(Ledger.checkpointDigestOfView(view())).toBytes();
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
    sender: owner.deviceId,
    recipient: phone.deviceId,
  };
  const ledger = () => Effect.sync(view);
  const prepare = (lookup = ledger) =>
    Envelopes.prepareEpochEnvelope({
      context: envelopeContext,
      key: secret,
      signer: owner.ledgerSigner,
      ledger: lookup,
    });
  const resign = (frame: Uint8Array) => {
    const unsigned = frame.subarray(0, -96);
    return concat([
      unsigned,
      owner.device(new TextEncoder().encode('lody-e2ee/epoch-env/v3\0'), unsigned),
    ]);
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

/** `device`'s ledger signer with its device signatures replaced: a fault or hook at report signing. */
export const withSignDevice = (
  device: { readonly ledgerSigner: DeviceKeySigner },
  signDevice: DeviceKeySigner['signDevice']
): DeviceKeySigner => ({
  deviceId: device.ledgerSigner.deviceId,
  keyBundle: device.ledgerSigner.keyBundle,
  signControl: device.ledgerSigner.signControl,
  signDevice,
});
