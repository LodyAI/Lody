import { Effect, Result, Scope } from 'effect';
import {
  Bytes,
  RECORD_SIGNATURE_CONTEXT,
  deriveDeviceKeySet,
  encodeCbor,
  hashRecordBytes,
  makeDeviceKeySigner,
  prepareLedgerCommand,
  prepareMemberJoin,
  signLedgerRecord,
  verifyLedger,
  type CborValue,
  type DeviceKeySigner,
  type LedgerCommand,
} from '@lody/e2ee-core/protocol';
import raw from '../../e2ee-core/test/ledger-v2-vector.json';

const fromHex = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'));
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
type VectorRecord = { readonly hex: string; readonly hash: string };

/**
 * The independent ledger v2 vector (packages/e2ee-core/test/ledger-v2-vector.json),
 * signed by fixed synthetic keys, as `{ anchor, records: { hash, hex }[] }`. Only
 * positions 0-14 are exposed: they cover every operation kind (admissions, roles, a
 * machine replacement, revocations, an abandoned epoch) and fit one history page.
 * Members: b1… owner (user a1…), b2… admin (user a2…), b3… guest (user a3…).
 */
export const ledgerVector = {
  anchor: raw.genesis.recordHash,
  records: raw.records
    .slice(0, 15)
    .map((hex, index): VectorRecord => ({ hex, hash: raw.recordHashes[index]! })),
};

// Owns the vector devices' signers for the whole test module.
const signerScope = Effect.runSync(Scope.make());
/** A vector device's ledger signer, from the seeds the vector publishes. */
export const vectorSigner = (name: string): Promise<DeviceKeySigner> => {
  const device = raw.devices.find((item) => item.name === name)!;
  const signatureSeed = fromHex(device.signatureSeed);
  const set = Result.getOrThrow(
    deriveDeviceKeySet({
      signatureSeed,
      encryptionSeed: fromHex(device.encryptionSeed),
      transportSeed: fromHex(device.transportSeed),
    })
  );
  return Effect.runPromise(
    Scope.provide(
      makeDeviceKeySigner({
        signatureSeed,
        encryptionPublicKey: set.bundle.encryptionPublicKey,
        transportPublicKey: set.bundle.transportPublicKey,
      }),
      signerScope
    )
  );
};

const viewOf = (records: readonly VectorRecord[]) =>
  Result.getOrThrow(
    verifyLedger({
      anchor: Result.getOrThrow(Bytes.genesisHash(fromHex(ledgerVector.anchor))),
      records: records.map((record) => fromHex(record.hex)),
      checkpoint: {
        head: Result.getOrThrow(Bytes.recordHash(fromHex(records.at(-1)!.hash))),
        length: records.length,
      },
    })
  );

/** The next genuine record after `records`: `command` signed by `signer`. */
export async function appendVectorRecord(
  records: readonly VectorRecord[],
  signer: DeviceKeySigner,
  command: LedgerCommand
): Promise<VectorRecord> {
  const proposal = Result.getOrThrow(
    prepareLedgerCommand(
      viewOf(records),
      Result.getOrThrow(Bytes.deviceId(signer.deviceId)),
      command
    )
  );
  const record = await Effect.runPromise(signLedgerRecord(proposal, signer));
  return { hex: toHex(record), hash: toHex(hashRecordBytes(record).toBytes()) };
}

/**
 * A four-record team ledger on the vector genesis and its position-1 capability
 * declaration: the owner admits a member (membership `0b…`, user `02…`, Bob's
 * vector keys), then promotes it to `role`.
 */
export async function roleChangeRecords(role: 'admin' | 'member' = 'admin') {
  const owner = await vectorSigner('owner');
  const bob = await vectorSigner('bob');
  const genesis = ledgerVector.records[0]!;
  const declared = ledgerVector.records[1]!;
  const membershipId = Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(0x0b)));
  const joined = await Effect.runPromise(
    prepareMemberJoin({
      genesis: Result.getOrThrow(Bytes.genesisHash(fromHex(ledgerVector.anchor))),
      requestId: Result.getOrThrow(Bytes.requestId(membershipId.toBytes())),
      userId: Result.getOrThrow(Bytes.userId(new Uint8Array(32).fill(0x02))),
      expiresAt: null,
      signer: bob,
    })
  );
  const admitted = await appendVectorRecord([genesis, declared], owner, {
    _tag: 'AdmitMember',
    membershipId,
    request: joined.request,
  });
  const promoted = await appendVectorRecord([genesis, declared, admitted], owner, {
    _tag: 'SetRole',
    membershipId,
    role,
  });
  return [genesis, declared, admitted, promoted] as const;
}

/**
 * A correctly signed record whose operation this client does not implement, such as a
 * declaration of an unknown capability. Signed directly, because the writer refuses it.
 */
export async function appendUnsupportedRecord(
  records: readonly VectorRecord[],
  signer: DeviceKeySigner,
  operation: CborValue
): Promise<VectorRecord> {
  const body: CborValue = [fromHex(records.at(-1)!.hash), signer.deviceId, operation];
  const bodyBytes = Result.getOrThrow(encodeCbor(body));
  const signature = await Effect.runPromise(
    signer.signControl(RECORD_SIGNATURE_CONTEXT, bodyBytes)
  );
  const record = Result.getOrThrow(encodeCbor([body, signature]));
  return { hex: toHex(record), hash: toHex(hashRecordBytes(record).toBytes()) };
}
