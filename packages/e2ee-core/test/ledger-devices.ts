import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { p384 } from '@noble/curves/nist.js';
import { Effect, Result } from 'effect';
import {
  prepareDeviceAdmission,
  prepareLedgerCommand,
  signGenesisRecord,
  signLedgerRecord,
  verifyLedger,
} from '@lody/e2ee-core/protocol';
import * as Bytes from '../src/internal/foundation/bytes';
import { encodeCbor, encodeEvidenceCbor, type CborValue } from '../src/internal/foundation/cbor';
import type { DeviceSigner } from '../src/internal/foundation/signing';
import {
  COMPOSITE_LABEL,
  compositeMessageRepresentative,
} from '../src/internal/crypto/composite-signature';
import {
  deviceIdOf,
  deviceKeyBundle,
  type DeviceKeyBundle,
} from '../src/internal/crypto/device-keys';
import type { DeviceKeySigner } from '../src/internal/crypto/device-signer';
import { deviceSigningInput, normalizeP384LowS } from '../src/internal/crypto/p384';
import {
  wasmMlDsa65PublicKey,
  wasmMlDsa65Sign,
  wasmP384Key,
} from '../src/internal/crypto/pq-signature-wasm';
import { deriveXWingPublicKey } from '../src/internal/crypto/xwing';
import {
  DEVICE_EVIDENCE_DOMAIN,
  JOIN_EVIDENCE_DOMAIN,
  possessionDigestOf,
} from '../src/internal/ledger/evidence';
import {
  RECORD_SIGNATURE_CONTEXT,
  hashRecordBytes,
  keyBundleCbor,
  kindTag,
  type DeviceKind,
} from '../src/internal/ledger/records';

/**
 * Synthetic test devices with synchronous signing: ML-DSA-65 in its
 * deterministic mode and ECDSA-P384 through OpenSSL, normalized to low-S.
 * Seeds are fixed fill bytes; never use these outside tests.
 */
const ok = <A, E>(result: Result.Result<A, E>) => Result.getOrThrow(result);
/** A 32-byte seed: `n` repeated for one-byte `n`, otherwise `n` big-endian before a fixed fill,
 * so tests can create more than 256 distinct devices. */
const fill = (n: number) => {
  const out = new Uint8Array(32).fill(n > 255 ? 0xa5 : n);
  if (n > 255) new DataView(out.buffer).setUint32(0, n);
  return out;
};

export interface TestDevice {
  readonly seed: number;
  /** Ed25519 transport key: the device key content, envelopes and reports still use. */
  readonly raw: Uint8Array;
  /** RFC 8410 PKCS#8 of the Ed25519 transport key, for importing it into WebCrypto. */
  readonly ed25519Pkcs8: Uint8Array;
  readonly publicKey: Bytes.SigningPublicKey;
  readonly signBytes: (message: Uint8Array) => Uint8Array;
  readonly signer: DeviceSigner;
  readonly encryptionPublicKey: Bytes.EncryptionPublicKey;
  readonly bundle: DeviceKeyBundle;
  readonly deviceId: Bytes.DeviceId;
  /** Composite control signature (formats-v1 §2.3), synchronous. */
  readonly control: (ctx: Uint8Array, message: Uint8Array) => Uint8Array;
  /** Device P-384 signature over `domain || encoding`, synchronous. */
  readonly device: (domain: Uint8Array, encoding: Uint8Array) => Uint8Array;
  readonly ledgerSigner: DeviceKeySigner;
  /** The same keys signing with ML-DSA randomness `rnd`: another valid signature of the same body. */
  readonly hedgedLedgerSigner: (rnd: Uint8Array<ArrayBuffer>) => DeviceKeySigner;
}

const devices = new Map<string, TestDevice>();
/**
 * Device `n`: signature and transport seeds are `n` repeated; the X-Wing key is
 * derived from `encryptionSeed` (default `n`) unless `encryptionPublicKey` is given.
 */
export function testDevice(
  n: number,
  options: { readonly encryptionSeed?: number; readonly encryptionPublicKey?: Uint8Array } = {}
): TestDevice {
  const encryption =
    options.encryptionPublicKey ?? deriveXWingPublicKey(fill(options.encryptionSeed ?? n))!;
  const cacheKey = `${n}:${Buffer.from(encryption).toString('hex')}`;
  const cached = devices.get(cacheKey);
  if (cached) return cached;
  const seed = fill(n);
  const ed = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seed)]),
    format: 'der',
    type: 'pkcs8',
  });
  const raw = new Uint8Array(
    createPublicKey(ed).export({ format: 'der', type: 'spki' }).subarray(-32)
  );
  const publicKey = ok(Bytes.signingPublicKey(raw));
  const signBytes = (message: Uint8Array) => new Uint8Array(sign(null, message, ed));
  const control = wasmP384Key(seed, 'control')!;
  const deviceKey = wasmP384Key(seed, 'device')!;
  const scalar = (pkcs8: Uint8Array) => pkcs8.slice(35, 83);
  const controlKey = scalar(control.pkcs8);
  const deviceP384 = scalar(deviceKey.pkcs8);
  const controlPublicKey = new Uint8Array([...wasmMlDsa65PublicKey(seed)!, ...control.publicKey]);
  const bundle = ok(
    deviceKeyBundle({
      controlPublicKey,
      signingPublicKey: deviceKey.publicKey,
      encryptionPublicKey: encryption,
      transportPublicKey: raw,
    })
  );
  const ecdsa = (key: Uint8Array, message: Uint8Array) =>
    normalizeP384LowS(p384.sign(message, key, { prehash: true, lowS: true, format: 'compact' }));
  const controlSign = (
    ctx: Uint8Array,
    message: Uint8Array,
    rnd: Uint8Array<ArrayBuffer> = new Uint8Array(32)
  ) => {
    const representative = compositeMessageRepresentative(ctx, message)!;
    const mldsa = wasmMlDsa65Sign(seed, rnd, COMPOSITE_LABEL, representative)!;
    return new Uint8Array([...mldsa, ...ecdsa(controlKey, representative)]);
  };
  const deviceSign = (domain: Uint8Array, encoding: Uint8Array) =>
    ecdsa(deviceP384, deviceSigningInput(domain, encoding));
  function hedged(rnd: Uint8Array<ArrayBuffer>): DeviceKeySigner {
    return Object.freeze({
      deviceId: deviceIdOf(bundle),
      keyBundle: bundle,
      signControl: (ctx: Uint8Array, message: Uint8Array) =>
        Effect.sync(() => controlSign(ctx, message, rnd)),
      signDevice: (domain: Uint8Array, encoding: Uint8Array) =>
        Effect.sync(() => deviceSign(domain, encoding)),
    });
  }
  const device: TestDevice = Object.freeze({
    seed: n,
    raw,
    ed25519Pkcs8: new Uint8Array(ed.export({ format: 'der', type: 'pkcs8' })),
    publicKey,
    signBytes,
    signer: {
      publicKey,
      sign: (message: Uint8Array) => Effect.sync(() => ok(Bytes.signature(signBytes(message)))),
    },
    encryptionPublicKey: ok(Bytes.encryptionPublicKey(encryption)),
    bundle,
    deviceId: ok(Bytes.deviceId(deviceIdOf(bundle))),
    control: (ctx: Uint8Array, message: Uint8Array) => controlSign(ctx, message),
    device: deviceSign,
    ledgerSigner: hedged(new Uint8Array(32)),
    hedgedLedgerSigner: hedged,
  });
  devices.set(cacheKey, device);
  return device;
}

/** A record `[body, controlSignature]` signed by `signer` under `lody-e2ee/sig/v2\0`. */
export function signRecord(signer: TestDevice, body: CborValue): Uint8Array<ArrayBuffer> {
  const bodyBytes = ok(encodeCbor(body));
  return ok(encodeCbor([body, signer.control(RECORD_SIGNATURE_CONTEXT, bodyBytes)]));
}
/** The mandatory position-1 record `[9, [1, 2]]`, signed by the genesis creator (formats-v1 §4.5). */
export const initialDeclaration = (genesis: Uint8Array, creator: TestDevice) =>
  signRecord(creator, ordinaryBody(hashRecordBytes(genesis).toBytes(), creator, [9, [1, 2]]));
/** Record hash of a record's body (formats-v1 §4.1). */
export const recordHashOf = (record: Uint8Array): Bytes.RecordHash => hashRecordBytes(record);

/** Real verified authority for Roost content providers on one synthetic workspace. */
export const makeRoostTestLedger = Effect.fnUntraced(function* (
  ownerSeed: number,
  epochKeyBytes: Uint8Array,
  peerSeed?: number
) {
  const owner = testDevice(ownerSeed);
  const peer = peerSeed === undefined ? undefined : testDevice(peerSeed);
  const membershipId = ok(Bytes.membershipId(new Uint8Array(16).fill(ownerSeed)));
  const created = yield* signGenesisRecord({
    userId: ok(Bytes.userId(fill(ownerSeed))),
    membershipId,
    initialKey: ok(Bytes.epochKey(epochKeyBytes.slice())),
    signer: owner.ledgerSigner,
  });
  const records: Uint8Array[] = [created.record, initialDeclaration(created.record, owner)];
  const verify = () =>
    ok(
      verifyLedger({
        anchor: created.genesis,
        records,
        checkpoint: { length: records.length, head: hashRecordBytes(records.at(-1)!) },
      })
    );
  if (peer) {
    const consent = yield* prepareDeviceAdmission({
      genesis: created.genesis,
      membershipId,
      kind: 'personal',
      signer: peer.ledgerSigner,
    });
    records.push(
      yield* signLedgerRecord(
        ok(prepareLedgerCommand(verify(), owner.deviceId, consent.command)),
        owner.ledgerSigner
      )
    );
  }
  const view = verify();
  return { owner, peer, genesis: created.genesis, view, ledger: () => Effect.succeed(view) };
});

/** The genesis body (formats-v1 §4.2). */
export const genesisBody = (
  creator: TestDevice,
  userId: Uint8Array,
  membershipId: Uint8Array,
  commitment: Uint8Array
): CborValue => [2, 1, keyBundleCbor(creator.bundle), userId, membershipId, commitment];
/** An ordinary body `[previousHash, signerDeviceId, operation]`. */
export const ordinaryBody = (
  previous: Uint8Array,
  signer: TestDevice,
  operation: CborValue
): CborValue => [previous, signer.deviceId.toBytes(), operation];

function evidence(subject: TestDevice, domain: Uint8Array, body: CborValue) {
  const bodyBytes = ok(encodeEvidenceCbor(body));
  const bytes = ok(
    encodeEvidenceCbor([
      body,
      subject.device(domain, bodyBytes),
      subject.control(domain, bodyBytes),
    ])
  );
  return { evidence: bytes, possessionDigest: possessionDigestOf(bytes) };
}
/** Tag 1 evidence by the joining device. */
export const memberEvidence = (
  subject: TestDevice,
  fields: {
    readonly genesis: Uint8Array;
    readonly requestId: Uint8Array;
    readonly userId: Uint8Array;
    readonly expiresAt: number | null;
  }
) =>
  evidence(subject, JOIN_EVIDENCE_DOMAIN, [
    fields.genesis,
    fields.requestId,
    fields.userId,
    keyBundleCbor(subject.bundle),
    fields.expiresAt,
  ]);
/** Tag 4 evidence by the admitted device. */
export const deviceEvidence = (
  subject: TestDevice,
  fields: {
    readonly genesis: Uint8Array;
    readonly membershipId: Uint8Array;
    readonly kind: DeviceKind;
    readonly machineId?: Uint8Array;
  }
) =>
  evidence(subject, DEVICE_EVIDENCE_DOMAIN, [
    fields.genesis,
    fields.membershipId,
    kindTag(fields.kind),
    keyBundleCbor(subject.bundle),
    ...(fields.machineId ? [fields.machineId] : []),
  ]);
/** Tag 4 operation admitting `subject`, with its real evidence digest. */
export const admitDeviceOperation = (
  subject: TestDevice,
  fields: {
    readonly genesis: Uint8Array;
    readonly membershipId: Uint8Array;
    readonly kind: DeviceKind;
    readonly machineId?: Uint8Array;
    readonly replaces?: Uint8Array | null;
  }
): CborValue => [
  4,
  kindTag(fields.kind),
  keyBundleCbor(subject.bundle),
  deviceEvidence(subject, fields).possessionDigest.toBytes(),
  ...(fields.kind === 'machine' ? [fields.machineId!, fields.replaces ?? null] : []),
];
/** Tag 1 operation admitting `subject` as a new member. */
export const admitMemberOperation = (
  subject: TestDevice,
  fields: {
    readonly genesis: Uint8Array;
    readonly membershipId: Uint8Array;
    readonly requestId: Uint8Array;
    readonly userId: Uint8Array;
    readonly expiresAt: number | null;
  }
): CborValue => [
  1,
  fields.membershipId,
  [
    fields.requestId,
    fields.userId,
    keyBundleCbor(subject.bundle),
    fields.expiresAt,
    memberEvidence(subject, fields).possessionDigest.toBytes(),
  ],
];
