import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { setEd25519WasmEnabled } from '../src/internal/foundation/ed25519-wasm';
import { Cause, Effect, Exit, Fiber, Result } from 'effect';
import { Point } from '@noble/ed25519';
import { createPrivateKey, sign, verify } from 'node:crypto';
import { verifySignatureEffect } from '../src/internal/foundation/signature';
import { signVerified } from '../src/internal/foundation/signing';
import { deriveXWingPublicKey } from '../src/internal/crypto/xwing';
import { testDevice } from './ledger-devices';
import {
  accountIdFromUserId,
  accountUserId,
  Bytes,
  deviceCredentialBindingBytes,
  signDeviceCredentialBinding,
  verifyDeviceCredentialBinding,
  executionIntentBytes,
  FORK_RESOLUTION_DOMAIN,
  encodeForkClaimResolutionBody,
  decodeForkClaimResolution,
  signForkClaimResolution,
  verifyForkClaimResolution,
  classifyLedgerClaim,
  verifyLedger,
  signGenesisRecord,
  prepareLedgerCommand,
  signLedgerRecord,
  hashRecordBytes,
  makeDeviceKeySigner,
  signExecutionIntent,
  verifyExecutionIntent,
  decodeCbor,
  encodeCbor,
  encodeDocumentContext,
  encodeContentContext,
  encodeContentHeader,
  contentKeyInfo,
  contentHkdfSalt,
  contentAad,
  inspectContentFrame,
  verifySignature,
  verifyContentSignature,
  type ContentScope,
  type ContentPurpose,
  type CborValue,
} from '../src/protocol';
import {
  decodeCandidateEnvelopesCbor,
  encodeCandidateEnvelopesCbor,
  decodeSnapshotCbor,
  encodeSnapshotCbor,
  MAX_CANDIDATE_ENVELOPES_BYTES,
} from '../src/internal/foundation/cbor';

const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
import v1 from './content-v1-vector.json';

const unboundDomain = new TextEncoder().encode('lody-content-aad/v1\0').length;
const vector = {
  publicKey: 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a',
  context: v1.contentCases[0]!.aad.slice(2 * unboundDomain, -2 * 39),
};

const hex = (s: string) => Uint8Array.from(Buffer.from(s, 'hex'));
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
function ok<A, E extends Error>(result: Result.Result<A, E>): A {
  if (Result.isFailure(result)) throw result.failure;
  return result.success;
}
const scope: ContentScope = {
  genesis: '11'.repeat(32),
  epoch: 0x01020304,
  resource: 'doc',
  purpose: 'doc-update',
};
const key = ok(Bytes.signingPublicKey(hex(vector.publicKey)));
const frame = () => hex(v1.contentCases[0]!.frame);
const boundFrame = () => hex(v1.contentCases[1]!.frame);
const signer = {
  deviceId: v1.params.ownerDeviceId,
  signingPublicKey: hex(v1.params.ownerSigningPublicKey),
};
const verifyContent = (
  bytes: Uint8Array,
  context: ContentScope,
  expected = signer,
  binding?: Uint8Array
) => Effect.runPromise(Effect.result(verifyContentSignature(bytes, context, expected, binding)));

// RFC 8032 section 7.1, test 1 (empty message). No generated key/signature pair.
const rfcSig = hex(
  'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555f' +
    'b8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b'
);

describe('owned public bytes and secrets', () => {
  it('copies input/output and keeps brands separate', () => {
    const input = hex(vector.publicKey);
    const signing = ok(Bytes.signingPublicKey(input));
    input.fill(0);
    signing.toBytes().fill(0);
    expect(signing.toBytes()).toEqual(hex(vector.publicKey));
    expect(signing.equals(key)).toBe(true);
    const genesis = ok(Bytes.genesisHash(key.toBytes()));
    // @ts-expect-error distinct protocol identities must not be interchangeable
    expect(signing.equals(genesis)).toBe(false);
  });
  it('does not expose epoch secret material through serialization', () => {
    const secret = ok(Bytes.epochKey(new Uint8Array(32).fill(0xab)));
    expect(JSON.stringify(secret)).toBe('{}');
    expect('toBytes' in secret).toBe(false);
    expect(Result.isFailure(Bytes.epochKey(new Uint8Array(31)))).toBe(true);
  });
  it.each([null, '00', new Uint8Array(31), new Uint8Array(33)])(
    'rejects malformed keys: %s',
    (value) => {
      expect(Result.isFailure(Bytes.signingPublicKey(value))).toBe(true);
      expect(Result.isFailure(Bytes.encryptionPublicKey(value))).toBe(true);
    }
  );
  it('checks X-Wing wire shape without claiming a key agreement', () => {
    expect(Result.isFailure(Bytes.encryptionPublicKey(new Uint8Array(1216)))).toBe(true);
    expect(Result.isFailure(Bytes.encryptionPublicKey(new Uint8Array(32).fill(1)))).toBe(true);
    expect(Result.isSuccess(Bytes.encryptionPublicKey(new Uint8Array(1216).fill(1)))).toBe(true);
  });
  it.each([-1, 1.5, NaN, Infinity, 2 ** 32])('rejects invalid epoch %s', (epoch) => {
    expect(Result.isFailure(Bytes.epochNumber(epoch))).toBe(true);
  });
});

describe('bounded canonical CBOR', () => {
  it('matches fixed bytes and owns decoded bytes', () => {
    const bytes = hex('8600171818f5f643010203');
    expect(ok(encodeCbor([0, 23, 24, true, null, new Uint8Array([1, 2, 3])]))).toEqual(bytes);
    const decoded = ok(decodeCbor(bytes));
    bytes.fill(0);
    expect(decoded).toEqual([0, 23, 24, true, null, new Uint8Array([1, 2, 3])]);
  });
  it.each(['', '1817', '9f00ff', '00ff', '824101', 'a0', '6161', '20', 'f93c00', 'f7', 'c000'])(
    'rejects malformed/noncanonical bytes %s',
    (wire) => {
      expect(Result.isFailure(decodeCbor(hex(wire)))).toBe(true);
    }
  );
  it('bounds depth, array count, byte strings and total size', () => {
    for (const wire of [
      '81'.repeat(10) + '00',
      '9821' + '00'.repeat(33),
      '591001' + '00'.repeat(4097),
    ])
      expect(Result.isFailure(decodeCbor(hex(wire)))).toBe(true);
    expect(Result.isFailure(decodeCbor(new Uint8Array(8193)))).toBe(true);
    expect(Result.isSuccess(encodeCbor([new Uint8Array(4096)]))).toBe(true);
    expect(Result.isFailure(encodeCbor([new Uint8Array(4097)]))).toBe(true);
  });
  it('keeps candidate envelopes compatible while isolating their count and byte budgets', () => {
    const entry = [new Uint8Array(32), new Uint8Array(256)];
    const legacy = Array.from({ length: 32 }, () => entry);
    const legacyBytes = ok(encodeSnapshotCbor(legacy));
    expect(ok(encodeCandidateEnvelopesCbor(legacy))).toEqual(legacyBytes);
    expect(ok(decodeCandidateEnvelopesCbor(legacyBytes))).toEqual(legacy);

    const envelopes = Array.from({ length: 4096 }, () => entry);
    const bytes = ok(encodeCandidateEnvelopesCbor(envelopes));
    expect(ok(decodeCandidateEnvelopesCbor(bytes))).toEqual(envelopes);
    for (const result of [
      encodeCbor(envelopes),
      encodeSnapshotCbor(envelopes),
      decodeCbor(bytes),
      decodeSnapshotCbor(bytes, MAX_SNAPSHOT_BYTES),
    ])
      expect(Result.isFailure(result) && result.failure.code).toBe('oversize');
    envelopes.push(entry);
    const tooMany = new Uint8Array([
      ...hex('991001'),
      ...bytes.subarray(3),
      ...ok(encodeCandidateEnvelopesCbor(entry)),
    ]);
    for (const result of [
      encodeCandidateEnvelopesCbor(envelopes),
      decodeCandidateEnvelopesCbor(tooMany),
    ])
      expect(Result.isFailure(result) && result.failure.code).toBe('oversize');

    const xwingEntry = [new Uint8Array(32).fill(0x11), new Uint8Array(1370).fill(0x22)];
    const xwingEnvelopes = Array.from({ length: 4096 }, () => xwingEntry);
    const xwingBytes = ok(encodeCandidateEnvelopesCbor(xwingEnvelopes));
    expect(xwingBytes.byteLength).toBeGreaterThan(MAX_SNAPSHOT_BYTES);
    expect(xwingBytes.byteLength).toBeLessThanOrEqual(MAX_CANDIDATE_ENVELOPES_BYTES);
    const decodedXwing = ok(decodeCandidateEnvelopesCbor(xwingBytes)) as readonly Uint8Array[][];
    expect(decodedXwing).toHaveLength(4096);
    expect(Buffer.from(decodedXwing[0]![0]!).equals(xwingEntry[0]!)).toBe(true);
    expect(Buffer.from(decodedXwing[0]![1]!).equals(xwingEntry[1]!)).toBe(true);
    expect(Buffer.from(decodedXwing[4095]![1]!).equals(xwingEntry[1]!)).toBe(true);
    // Snapshot encoding has no fixed total: only the caller's budget bounds it.
    const large = [new Uint8Array(MAX_SNAPSHOT_BYTES + 1)];
    expect(ok(encodeSnapshotCbor(large)).byteLength).toBeGreaterThan(MAX_SNAPSHOT_BYTES);
    const capped = encodeSnapshotCbor(large, MAX_SNAPSHOT_BYTES);
    expect(Result.isFailure(capped) && capped.failure.code).toBe('oversize');
    const snapshotAttempt = decodeSnapshotCbor(xwingBytes, MAX_SNAPSHOT_BYTES);
    expect(Result.isFailure(snapshotAttempt) && snapshotAttempt.failure.code).toBe('oversize');

    // Array header + bstr header + payload exactly fills the local candidate budget.
    const exact = [new Uint8Array(MAX_CANDIDATE_ENVELOPES_BYTES - 6)];
    const full = ok(encodeCandidateEnvelopesCbor(exact));
    expect(full.byteLength).toBe(MAX_CANDIDATE_ENVELOPES_BYTES);
    const decodedFull = ok(decodeCandidateEnvelopesCbor(full)) as readonly Uint8Array[];
    expect(decodedFull).toHaveLength(1);
    expect(Buffer.from(decodedFull[0]!).equals(exact[0]!)).toBe(true);
    expect(
      Result.isFailure(
        encodeCandidateEnvelopesCbor([new Uint8Array(MAX_CANDIDATE_ENVELOPES_BYTES - 5)])
      )
    ).toBe(true);
    expect(
      Result.isFailure(
        decodeCandidateEnvelopesCbor(new Uint8Array(MAX_CANDIDATE_ENVELOPES_BYTES + 1))
      )
    ).toBe(true);
    for (const wire of ['9817' + '80'.repeat(23), '9f80ff', '80ff', '824100'])
      expect(Result.isFailure(decodeCandidateEnvelopesCbor(hex(wire)))).toBe(true);
  });
  it('rejects shared expansion before exhausting the traversal budget', () => {
    // The guard keeps a regression from killing the test runner. It is not a
    // time limit: an 8192-byte encoding cannot contain this many scalar visits.
    let visits = 0;
    const leaf = [0];
    Object.defineProperty(leaf, 0, {
      get: () => {
        if (++visits > 8192) throw new Error('expanded beyond the wire budget');
        return 0;
      },
    });
    let value: CborValue = leaf;
    for (let i = 0; i < 6; i++) value = Array(32).fill(value);
    const result = encodeCbor(value);
    expect(Result.isFailure(result) && result.failure.code).toBe('oversize');
  });
  it('accepts shared values, rejects cycles, and snapshots each input occurrence', () => {
    const shared = [0, new Uint8Array([1])];
    expect(toHex(ok(encodeCbor([shared, shared])))).toBe('828200410182004101');
    const cyclic: CborValue[] = [];
    cyclic.push(cyclic);
    const result = encodeCbor(cyclic);
    expect(Result.isFailure(result) && result.failure.code).toBe('canonical');

    const changing = [0];
    Object.defineProperty(changing, 0, {
      get: () => {
        Object.defineProperty(changing, 0, { value: new Uint8Array(8193) });
        return 0;
      },
      configurable: true,
    });
    expect(toHex(ok(encodeCbor(changing)))).toBe('8100');
  });
  it('preserves the exact 8192-byte limit, including repeated byte strings', () => {
    const shared = new Uint8Array(256);
    const value = [...Array<Uint8Array>(31).fill(shared), new Uint8Array(159)];
    const bytes = ok(encodeCbor(value));
    expect(bytes.byteLength).toBe(8192);
    expect(toHex(bytes)).toBe(
      '9820' + ('590100' + '00'.repeat(256)).repeat(31) + '589f' + '00'.repeat(159)
    );
    expect(ok(decodeCbor(bytes))).toEqual(value);
    value[31] = new Uint8Array(160);
    const result = encodeCbor(value);
    expect(Result.isFailure(result) && result.failure.code).toBe('oversize');
  });
  it('preserves depth, array, byte-string and integer header boundaries', () => {
    let value: CborValue = 0;
    for (let i = 0; i < 8; i++) value = [value];
    expect(toHex(ok(encodeCbor(value)))).toBe('81'.repeat(8) + '00');
    expect(Result.isFailure(encodeCbor([value]))).toBe(true);
    expect(toHex(ok(encodeCbor(Array(32).fill(0))))).toBe('9820' + '00'.repeat(32));
    expect(Result.isFailure(encodeCbor(Array(33).fill(0)))).toBe(true);
    for (const [length, header] of [
      [23, '57'],
      [24, '5818'],
      [255, '58ff'],
      [256, '590100'],
    ] as const) {
      expect(toHex(ok(encodeCbor(new Uint8Array(length))))).toBe(header + '00'.repeat(length));
    }
    expect(
      toHex(
        ok(
          encodeCbor([
            23,
            24,
            255,
            256,
            65535,
            65536,
            0xffffffff,
            0x100000000,
            Number.MAX_SAFE_INTEGER,
          ])
        )
      )
    ).toBe('8917181818ff19010019ffff1a000100001affffffff1b00000001000000001b001fffffffffffff');
  });
});

describe('strict Ed25519', () => {
  it('keeps warmed key validation bound to owned bytes without trusting wrappers or signatures', () => {
    const input = hex(vector.publicKey);
    const first = ok(Bytes.signingPublicKey(input));
    const second = ok(Bytes.signingPublicKey(input));
    expect(second).not.toBe(first);
    second.toBytes().fill(0);
    expect(first.toBytes()).toEqual(hex(vector.publicKey));
    expect(ok(verifySignature(input, new Uint8Array(), rfcSig))).toBeUndefined();

    const other = Point.BASE.multiply(2n).toBytes();
    input.set(other);
    expect(ok(Bytes.signingPublicKey(input)).toBytes()).toEqual(other);
    expect(Result.isFailure(verifySignature(input, new Uint8Array(), rfcSig))).toBe(true);
    input.set(hex(vector.publicKey));
    expect(ok(verifySignature(input, new Uint8Array(), rfcSig))).toBeUndefined();
    expect(Result.isFailure(verifySignature(input, new Uint8Array([1]), rfcSig))).toBe(true);

    const Constructor = Object.getPrototypeOf(first).constructor as new (
      kind: string,
      bytes: Uint8Array
    ) => Bytes.SigningPublicKey;
    const torsion = hex('ec' + 'ff'.repeat(30) + '7f');
    const mixed = Point.fromBytes(first.toBytes(), false)
      .add(Point.fromBytes(torsion, false))
      .toBytes();
    for (const bytes of [
      hex('01' + '00'.repeat(31)),
      new Uint8Array(32),
      new Uint8Array(32).fill(255),
      mixed,
    ]) {
      const forged = new Constructor('SigningPublicKey', bytes);
      expect(Result.isFailure(Bytes.signingPublicKey(forged))).toBe(true);
      expect(Result.isFailure(verifySignature(forged, new Uint8Array(), rfcSig))).toBe(true);
      input.set(forged.toBytes());
      expect(Result.isFailure(Bytes.signingPublicKey(input))).toBe(true);
      expect(Result.isFailure(verifySignature(input, new Uint8Array(), rfcSig))).toBe(true);
    }
    // Churn beyond the retained key budget, then reuse and mutate the original input.
    for (let scalar = 3n; scalar < 261n; scalar++)
      ok(Bytes.signingPublicKey(Point.BASE.multiply(scalar).toBytes()));
    input.set(hex(vector.publicKey));
    expect(ok(verifySignature(input, new Uint8Array(), rfcSig))).toBeUndefined();
    input.fill(0);
    expect(Result.isFailure(verifySignature(input, new Uint8Array(), rfcSig))).toBe(true);
    expect(first.toBytes()).toEqual(hex(vector.publicKey));
  });
  it('accepts the RFC vector through Result and existing Effect', async () => {
    expect(ok(verifySignature(key.toBytes(), new Uint8Array(), rfcSig))).toBeUndefined();
    await Effect.runPromise(
      Effect.fromResult(verifySignature(key.toBytes(), new Uint8Array(), rfcSig))
    );
    expect(Result.isFailure(verifySignature(key.toBytes(), new Uint8Array([1]), rfcSig))).toBe(
      true
    );
  });
  it('rejects identity, noncanonical and mixed-torsion public keys and R', () => {
    const torsion = hex('ec' + 'ff'.repeat(30) + '7f');
    const mixed = Point.fromBytes(key.toBytes(), false)
      .add(Point.fromBytes(torsion, false))
      .toBytes();
    for (const pk of [
      hex('01' + '00'.repeat(31)),
      new Uint8Array(32),
      new Uint8Array(32).fill(255),
      mixed,
    ]) {
      expect(Result.isFailure(Bytes.signingPublicKey(pk))).toBe(true);
      expect(Result.isFailure(verifySignature(pk, new Uint8Array(), rfcSig))).toBe(true);
    }
    const sig = rfcSig.slice();
    sig.set(
      Point.fromBytes(sig.subarray(0, 32), false).add(Point.fromBytes(torsion, false)).toBytes()
    );
    expect(Result.isFailure(verifySignature(key.toBytes(), new Uint8Array(), sig))).toBe(true);
  });
  it('rejects noncanonical S and incorrect signature lengths', () => {
    const sig = rfcSig.slice();
    sig.fill(255, 32);
    for (const s of [sig, rfcSig.slice(1), new Uint8Array(65)])
      expect(Result.isFailure(verifySignature(key.toBytes(), new Uint8Array(), s))).toBe(true);
  });
});

describe('fixed native Ed25519 verification', () => {
  // These cover the Web Crypto fallback used when WebAssembly is unavailable.
  beforeAll(() => setEd25519WasmEnabled(false));
  afterAll(() => setEd25519WasmEnabled(true));
  const privateKey = createPrivateKey({
    format: 'der',
    type: 'pkcs8',
    key: Buffer.from(
      '302e020100300506032b6570042204209d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
      'hex'
    ),
  });
  const native = (pk: unknown, message: Uint8Array, sig: unknown) =>
    Effect.runPromise(Effect.result(verifySignatureEffect(pk, message, sig)));
  it('agrees with the strict synchronous verifier on RFC/native signatures and malformed tuples', async () => {
    const pk = key.toBytes(),
      message = Uint8Array.of(173, 1, 2),
      sig = new Uint8Array(sign(null, message, privateKey));
    for (const [data, signed] of [
      [new Uint8Array(), rfcSig],
      [message, sig],
    ] as const) {
      expect(Result.isSuccess(verifySignature(pk, data, signed))).toBe(true);
      expect(Result.isSuccess(await native(pk, data, signed))).toBe(true);
    }
    const torsion = Point.fromBytes(hex('ec' + 'ff'.repeat(30) + '7f'), false);
    const mixedKey = Point.fromBytes(pk, false).add(torsion).toBytes();
    const mixedR = sig.slice();
    mixedR.set(Point.fromBytes(sig.subarray(0, 32), false).add(torsion).toBytes());
    const noncanonicalR = sig.slice();
    noncanonicalR.fill(255, 0, 32);
    const scalar = sig.slice();
    scalar.fill(255, 32);
    const malformed = [
      [pk, Uint8Array.of(173, 1, 3), sig],
      [Point.BASE.toBytes(), message, sig],
      [hex('01' + '00'.repeat(31)), message, sig],
      [new Uint8Array(32), message, sig],
      [new Uint8Array(32).fill(255), message, sig],
      [mixedKey, message, sig],
      [pk, message, mixedR],
      [pk, message, noncanonicalR],
      [pk, message, scalar],
      [pk, message, sig.slice(1)],
      [pk, message, new Uint8Array(65)],
    ] as const;
    for (const [publicKey, data, signed] of malformed) {
      const expected = verifySignature(publicKey, data, signed),
        actual = await native(publicKey, data, signed);
      expect(Result.isFailure(expected)).toBe(true);
      expect(Result.isFailure(actual) && actual.failure.code).toBe(
        Result.isFailure(expected) && expected.failure.code
      );
    }
  });
  it('uses the fixed strict JS verifier when neither WASM nor native Ed25519 is available', async () => {
    const message = Uint8Array.of(173, 27, 31);
    const sig = new Uint8Array(sign(null, message, privateKey));
    const spy = vi
      .spyOn(globalThis.crypto.subtle, 'importKey')
      .mockRejectedValue(new DOMException('Ed25519 unsupported', 'NotSupportedError'));
    try {
      expect(Result.isSuccess(await native(key.toBytes(), message, sig))).toBe(true);
      expect(Result.isFailure(await native(key.toBytes(), Uint8Array.of(173, 27, 32), sig))).toBe(
        true
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('owns all inputs before awaiting native import, reuses exact successes and rejects changed messages', async () => {
    const pk = key.toBytes(),
      message = Uint8Array.of(173, 2, 3),
      sig = new Uint8Array(sign(null, message, privateKey));
    const original = { pk: pk.slice(), message: message.slice(), sig: sig.slice() };
    const subtle = globalThis.crypto.subtle,
      importKey = subtle.importKey.bind(subtle);
    let entered!: () => void, release!: () => void, scratch: Uint8Array | undefined;
    const arrived = new Promise<void>((resolve) => {
        entered = resolve;
      }),
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
    const spy = vi.spyOn(subtle, 'importKey').mockImplementation(async (...args) => {
      scratch = args[1] as Uint8Array;
      entered();
      await gate;
      return importKey(...args);
    });
    try {
      const work = native(pk, message, sig);
      await arrived;
      pk.fill(0);
      message.fill(0);
      sig.fill(0);
      expect(scratch).toEqual(original.pk);
      release();
      expect(Result.isSuccess(await work)).toBe(true);
      expect(scratch).toEqual(new Uint8Array(32));
      expect(Result.isSuccess(verifySignature(original.pk, original.message, original.sig))).toBe(
        true
      );
      expect(
        Result.isFailure(verifySignature(original.pk, Uint8Array.of(173, 2, 4), original.sig))
      ).toBe(true);
    } finally {
      release();
      spy.mockRestore();
    }
  });
  it('awaits an interrupted native verify and clears owned scratch after actual settlement', async () => {
    const pk = key.toBytes(),
      message = Uint8Array.of(173, 3, 4),
      sig = new Uint8Array(sign(null, message, privateKey));
    const subtle = globalThis.crypto.subtle,
      verifyNative = subtle.verify.bind(subtle);
    let scratchMessage: Uint8Array | undefined, scratchSignature: Uint8Array | undefined;
    let entered!: () => void, release!: () => void;
    const arrived = new Promise<void>((resolve) => {
        entered = resolve;
      }),
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
    const spy = vi.spyOn(subtle, 'verify').mockImplementation(async (...args) => {
      scratchSignature = args[2] as Uint8Array;
      scratchMessage = args[3] as Uint8Array;
      entered();
      await gate;
      return verifyNative(...args);
    });
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const worker = yield* Effect.forkChild(verifySignatureEffect(pk, message, sig));
            yield* Effect.promise(() => arrived);
            worker.interruptUnsafe();
            expect(worker.pollUnsafe()).toBeUndefined();
            expect(scratchMessage).toEqual(message);
            expect(scratchSignature).toEqual(sig);
            release();
            const exit = yield* Fiber.await(worker);
            expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
            expect(scratchMessage).toEqual(new Uint8Array(message.length));
            expect(scratchSignature).toEqual(new Uint8Array(64));
          })
        )
      );
      expect(message).toEqual(Uint8Array.of(173, 3, 4));
    } finally {
      release();
      spy.mockRestore();
    }
  });
  it('separates backend failure from bad signatures and clears failed import scratch', async () => {
    const message = Uint8Array.of(173, 4, 5),
      sig = new Uint8Array(sign(null, message, privateKey));
    let scratch: Uint8Array | undefined;
    const spy = vi
      .spyOn(globalThis.crypto.subtle, 'importKey')
      .mockImplementation(async (...args) => {
        scratch = args[1] as Uint8Array;
        throw new Error('synthetic native unavailable');
      });
    try {
      const result = await native(key.toBytes(), message, sig);
      expect(Result.isFailure(result) && result.failure).toMatchObject({
        _tag: 'NativeSignatureError',
        code: 'native-unavailable',
      });
      expect(scratch).toEqual(new Uint8Array(32));
      expect(Result.isSuccess(verifySignature(key.toBytes(), message, sig))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
  it('preserves native-unavailable when checking a borrowed signer result', async () => {
    const message = Uint8Array.of(173, 6, 7);
    const signer = {
      publicKey: key,
      sign: (data: Uint8Array) =>
        Effect.sync(() => ok(Bytes.signature(new Uint8Array(sign(null, data, privateKey))))),
    };
    const spy = vi
      .spyOn(globalThis.crypto.subtle, 'importKey')
      .mockRejectedValue(new Error('synthetic native unavailable'));
    try {
      const result = await Effect.runPromise(Effect.result(signVerified(signer, message)));
      expect(Result.isFailure(result) && result.failure).toMatchObject({
        _tag: 'ContentError',
        code: 'native-unavailable',
      });
    } finally {
      spy.mockRestore();
    }
  });
  it('bounds successful tuples and does not retain messages above 8192 bytes', async () => {
    const pk = key.toBytes(),
      original = Uint8Array.of(173, 5, 0),
      originalSig = new Uint8Array(sign(null, original, privateKey));
    expect(Result.isSuccess(await native(pk, original, originalSig))).toBe(true);
    for (let i = 0; i < 257; i++) {
      const message = Uint8Array.of(174, i >>> 8, i & 255),
        signed = new Uint8Array(sign(null, message, privateKey));
      expect(Result.isSuccess(await native(pk, message, signed))).toBe(true);
    }
    const big = new Uint8Array(8193).fill(175),
      bigSig = new Uint8Array(sign(null, big, privateKey));
    expect(Result.isSuccess(await native(pk, big, bigSig))).toBe(true);
    const limit = new Uint8Array(8192).fill(176),
      limitSig = new Uint8Array(sign(null, limit, privateKey));
    expect(Result.isSuccess(await native(pk, limit, limitSig))).toBe(true);
    const spy = vi
      .spyOn(globalThis.crypto.subtle, 'importKey')
      .mockRejectedValue(new Error('synthetic native unavailable'));
    try {
      expect(Result.isSuccess(await native(pk, limit, limitSig))).toBe(true);
      for (const [message, signed] of [
        [original, originalSig],
        [big, bigSig],
      ] as const) {
        const result = await native(pk, message, signed);
        expect(Result.isFailure(result) && result.failure.code).toBe('native-unavailable');
      }
    } finally {
      spy.mockRestore();
    }
  });
});

describe('v1 content context and signature', () => {
  it('matches fixed context and independent frame bytes', async () => {
    expect(toHex(ok(encodeContentContext(scope)))).toBe(vector.context);
    expect(toHex(ok(encodeDocumentContext(scope)))).toBe(vector.context.slice(0, -2));
    expect(
      ok(encodeContentHeader({ ...scope, docEpoch: 0, signerDeviceId: signer.deviceId }))
    ).toEqual(frame().subarray(0, 39));
    const verified = await verifyContent(frame(), scope);
    expect(Result.isSuccess(verified) && verified.success).toEqual({
      version: 1,
      docEpoch: 0,
      epoch: scope.epoch,
      signerDeviceId: signer.deviceId,
    });
  });
  it('shares document key info but separates purpose in AAD and signatures', () => {
    for (const purpose of [
      'doc-update',
      'doc-snapshot',
      'flock-update',
      'flock-snapshot',
      'roost-update',
    ] as const) {
      expect(ok(contentKeyInfo({ ...scope, purpose }))).toEqual(ok(contentKeyInfo(scope)));
      if (purpose !== scope.purpose)
        expect(ok(contentAad({ ...scope, purpose }, new Uint8Array()))).not.toEqual(
          ok(contentAad(scope, new Uint8Array()))
        );
    }
    expect(toHex(ok(encodeContentContext({ ...scope, purpose: 'roost-update' })))).toBe(
      vector.context.slice(0, -2) + '0a'
    );
    expect(toHex(ok(contentKeyInfo(scope)))).toBe(
      toHex(new TextEncoder().encode('lody-document-key/v1\0')) + vector.context.slice(0, -2)
    );
    contentHkdfSalt().fill(0);
    expect(new TextDecoder().decode(contentHkdfSalt())).toBe('lody-content-hkdf/v1\0');
  });
  it.each([
    { genesis: '12'.repeat(32) },
    { resource: 'other' },
    { epoch: 2 },
    { purpose: 'doc-snapshot' as ContentPurpose },
    { purpose: 'roost-update' as ContentPurpose },
    { purpose: 'rpc-request' as ContentPurpose },
  ])('rejects substituted trusted context %j', async (change) => {
    expect(Result.isFailure(await verifyContent(frame(), { ...scope, ...change }))).toBe(true);
  });
  it('rejects a substituted signer and tampered payload/signature', async () => {
    const machine = {
      deviceId: v1.params.machineDeviceId,
      signingPublicKey: hex(v1.params.machineSigningPublicKey),
    };
    expect(Result.isFailure(await verifyContent(frame(), scope, machine))).toBe(true);
    expect(
      Result.isFailure(
        await verifyContent(frame(), scope, {
          ...signer,
          signingPublicKey: machine.signingPublicKey,
        })
      )
    ).toBe(true);
    for (const offset of [7, 39, 63, 79, frame().length - 1]) {
      const bytes = frame();
      bytes[offset] ^= 1;
      expect(Result.isFailure(await verifyContent(bytes, scope))).toBe(true);
    }
  });
  it('authenticates the independent binding and cannot retry as unbound', async () => {
    const bytes = boundFrame();
    const binding = hex(v1.contentCases[1]!.additionalData!);
    expect(Result.isSuccess(await verifyContent(bytes, scope, signer, binding))).toBe(true);
    for (const other of [undefined, hex('abce'), new Uint8Array(1025)])
      expect(Result.isFailure(await verifyContent(bytes, scope, signer, other))).toBe(true);
    expect(Result.isFailure(await verifyContent(frame(), scope, signer, binding))).toBe(true);
  });
  it.each([0, 2, 255])('rejects unsupported content version %s', (version) => {
    const bytes = frame();
    bytes[0] = version;
    expect(Result.isFailure(inspectContentFrame(bytes))).toBe(true);
  });
  it('rejects nonzero docEpoch, truncation, trailing bytes and invalid context encodings', async () => {
    const bytes = frame();
    bytes[6] = 1;
    expect(Result.isFailure(inspectContentFrame(bytes))).toBe(true);
    expect(Result.isFailure(inspectContentFrame(frame().subarray(1)))).toBe(true);
    expect(Result.isFailure(await verifyContent(new Uint8Array([...frame(), 0]), scope))).toBe(
      true
    );
    for (const change of [
      { genesis: 'AA'.repeat(32) },
      { epoch: -1 },
      { docEpoch: 1 },
      { resource: 'a b' },
      { resource: '文' },
      { purpose: 'unknown' },
    ])
      expect(Result.isFailure(encodeContentContext({ ...scope, ...change } as ContentScope))).toBe(
        true
      );
  });
});

it('agrees across backends on strict Ed25519 subgroup-edge vectors', async () => {
  const { utils } = await import('@noble/ed25519');
  const { sha512 } = await import('@noble/hashes/sha2.js');
  const L = 2n ** 252n + 27742317777372353535851937790883648493n;
  const le = (bytes: Uint8Array) => {
    let n = 0n;
    for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i]!);
    return n;
  };
  const le32 = (n: bigint) =>
    Uint8Array.from({ length: 32 }, (_, i) => Number((n >> BigInt(8 * i)) & 255n));
  // RFC test seed; synthetic signing only inside this regression fixture.
  const ext = utils.getExtendedPublicKey(
    hex('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60')
  );
  const torsion = Point.fromBytes(hex('ec' + 'ff'.repeat(30) + '7f'), false);
  const message = new Uint8Array([4, 5]);
  const r = le(sha512(new Uint8Array([...ext.prefix, ...message]))) % L;
  const vectors: { name: string; A: Uint8Array; sig: Uint8Array; accepted: boolean }[] = [];
  for (const shift of ['neither', 'A', 'R']) {
    const A = shift === 'A' ? ext.point.add(torsion).toBytes() : ext.pointBytes;
    const R =
      shift === 'R'
        ? Point.BASE.multiply(r).add(torsion).toBytes()
        : Point.BASE.multiply(r).toBytes();
    const k = le(sha512(new Uint8Array([...R, ...A, ...message]))) % L;
    const sig = new Uint8Array([...R, ...le32((r + k * ext.scalar) % L)]);
    // Establish the cofactored equation directly; noble's verify policy is
    // independent of the strict public verifier under test.
    const S = le(sig.subarray(32));
    const left = Point.BASE.multiply(S).multiply(8n);
    const right = Point.fromBytes(R, false).add(Point.fromBytes(A, false).multiply(k)).multiply(8n);
    expect(left.equals(right)).toBe(true);
    vectors.push({ name: `torsion shift ${shift}`, A, sig, accepted: shift === 'neither' });
  }
  // r=0 gives a valid prime-subgroup equation, but native providers disagree on
  // this identity R. Both public paths must reject it before native verification.
  const R = Point.ZERO.toBytes(),
    k = le(sha512(new Uint8Array([...R, ...ext.pointBytes, ...message]))) % L;
  const zeroNonceSignature = new Uint8Array([...R, ...le32((k * ext.scalar) % L)]);
  expect(
    Point.BASE.multiply(le(zeroNonceSignature.subarray(32))).equals(ext.point.multiply(k))
  ).toBe(true);
  vectors.push({ name: 'identity R', A: ext.pointBytes, sig: zeroNonceSignature, accepted: false });
  // Identity A can satisfy the equation without a signing secret; key validation
  // rejects it independently of the provider's policy.
  vectors.push({
    name: 'identity A',
    A: Point.ZERO.toBytes(),
    sig: new Uint8Array([...Point.BASE.multiply(r).toBytes(), ...le32(r)]),
    accepted: false,
  });
  const noncanonicalScalar = vectors[0]!.sig.slice();
  noncanonicalScalar.set(le32(L), 32);
  vectors.push({
    name: 'noncanonical S',
    A: ext.pointBytes,
    sig: noncanonicalScalar,
    accepted: false,
  });
  const noncanonicalR = vectors[0]!.sig.slice();
  noncanonicalR.fill(255, 0, 32);
  vectors.push(
    { name: 'noncanonical R', A: ext.pointBytes, sig: noncanonicalR, accepted: false },
    {
      name: 'noncanonical A',
      A: new Uint8Array(32).fill(255),
      sig: vectors[0]!.sig,
      accepted: false,
    }
  );
  for (const edgeVector of vectors) {
    const pure = verifySignature(edgeVector.A, message, edgeVector.sig),
      native = await Effect.runPromise(
        Effect.result(verifySignatureEffect(edgeVector.A, message, edgeVector.sig))
      );
    expect(Result.isSuccess(pure), edgeVector.name).toBe(edgeVector.accepted);
    expect(Result.isSuccess(native), edgeVector.name).toBe(edgeVector.accepted);
    if (Result.isFailure(pure))
      expect(Result.isFailure(native) && native.failure.code, edgeVector.name).toBe(
        pure.failure.code
      );
  }
});

describe('device credential binding v2', () => {
  const device = testDevice(7);
  const context = {
    genesis: ok(Bytes.genesisHash(new Uint8Array(32).fill(0x11))),
    pairingSessionId: new Uint8Array(16).fill(0x22),
    deviceId: device.deviceId,
    credentialHash: new Uint8Array(32).fill(0x33),
  };
  const domain = new TextEncoder().encode('lody-e2ee/device-credential-binding/v2\0');
  const signed = () =>
    Effect.runPromise(
      signDeviceCredentialBinding({
        genesis: context.genesis,
        pairingSessionId: context.pairingSessionId,
        credentialHash: context.credentialHash,
        signer: device.ledgerSigner,
      })
    );
  it('signs the fixed 112-byte layout with the device P-384 key (formats-v1 §15)', async () => {
    const body = ok(deviceCredentialBindingBytes(context));
    expect(toHex(body)).toBe(
      '11'.repeat(32) + '22'.repeat(16) + toHex(device.deviceId.toBytes()) + '33'.repeat(32)
    );
    const signature = await signed();
    expect(signature.length).toBe(96);
    expect(toHex(signature)).toBe(toHex(device.device(domain, body)));
    expect(
      Result.isSuccess(
        verifyDeviceCredentialBinding(context, device.bundle.signingPublicKey, signature)
      )
    ).toBe(true);
  });
  it('rejects another session, genesis, device, key or credential hash and malformed lengths', async () => {
    const signature = await signed();
    const other = testDevice(8);
    for (const altered of [
      { ...context, genesis: ok(Bytes.genesisHash(new Uint8Array(32).fill(0x12))) },
      { ...context, pairingSessionId: new Uint8Array(16).fill(0x23) },
      { ...context, credentialHash: new Uint8Array(32).fill(0x34) },
      { ...context, deviceId: other.deviceId },
    ])
      expect(
        Result.isFailure(
          verifyDeviceCredentialBinding(altered, device.bundle.signingPublicKey, signature)
        )
      ).toBe(true);
    expect(
      Result.isFailure(
        verifyDeviceCredentialBinding(context, other.bundle.signingPublicKey, signature)
      )
    ).toBe(true);
    for (const [pairingSessionId, credentialHash] of [
      [new Uint8Array(15), context.credentialHash],
      [context.pairingSessionId, new Uint8Array(31)],
    ])
      expect(
        Result.isFailure(
          deviceCredentialBindingBytes({
            ...context,
            pairingSessionId: pairingSessionId!,
            credentialHash: credentialHash!,
          })
        )
      ).toBe(true);
    const bad = new Uint8Array(signature);
    bad[95] ^= 1;
    expect(
      Result.isFailure(verifyDeviceCredentialBinding(context, device.bundle.signingPublicKey, bad))
    ).toBe(true);
    expect(
      Result.isFailure(
        verifyDeviceCredentialBinding(
          context,
          device.bundle.signingPublicKey,
          signature.subarray(0, 64)
        )
      )
    ).toBe(true);
  });
});

describe('execution intent v2', () => {
  const intent = {
    kind: 1,
    genesis: ok(Bytes.genesisHash(new Uint8Array(32).fill(0x11))),
    workspaceId: 'workspace',
    targetMachineId: 'machine',
    scope: 'session',
    messageId: 'turn',
    contentDigest: new Uint8Array(32).fill(0x44),
    ledgerPosition: 42,
    ledgerHead: ok(Bytes.recordHash(new Uint8Array(32).fill(0x77))),
  };
  const withSigner = <A>(
    use: (
      signer: Effect.Success<ReturnType<typeof makeDeviceKeySigner>>
    ) => Effect.Effect<A, unknown>
  ) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const signer = yield* makeDeviceKeySigner({
            signatureSeed: new Uint8Array(32).fill(0x33),
            encryptionPublicKey: deriveXWingPublicKey(new Uint8Array(32).fill(0x55))!,
            transportPublicKey: hex(
              'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a'
            ),
          });
          return yield* use(signer);
        })
      )
    );
  it('matches the fixed v2 encoding and P-384 device signature', async () => {
    const field = (text: string) =>
      Buffer.from([0, text.length]).toString('hex') + Buffer.from(text).toString('hex');
    expect(toHex(ok(executionIntentBytes(intent)))).toBe(
      Buffer.from('lody-e2ee/execution-intent/v2\0').toString('hex') +
        '01' +
        '11'.repeat(32) +
        field('workspace') +
        field('machine') +
        field('session') +
        field('turn') +
        '44'.repeat(32) +
        '000000000000002a' +
        '77'.repeat(32)
    );
    await withSigner((signer) =>
      Effect.gen(function* () {
        const signature = yield* signExecutionIntent({ ...intent, signer });
        expect(signature).toHaveLength(96);
        expect(
          Result.isSuccess(
            verifyExecutionIntent(intent, signer.keyBundle.signingPublicKey, signature)
          )
        ).toBe(true);
      })
    );
  });
  it('rejects any altered field, ledger claim, or malformed input', async () => {
    await withSigner((signer) =>
      Effect.gen(function* () {
        const signature = yield* signExecutionIntent({ ...intent, signer });
        for (const altered of [
          { ...intent, kind: 2 },
          { ...intent, kind: 3 },
          { ...intent, kind: 4 },
          { ...intent, scope: 'other-session' },
          { ...intent, messageId: 'other-turn' },
          { ...intent, targetMachineId: 'other-machine' },
          { ...intent, workspaceId: 'other-workspace' },
          { ...intent, genesis: ok(Bytes.genesisHash(new Uint8Array(32).fill(0x12))) },
          { ...intent, contentDigest: new Uint8Array(32).fill(0x45) },
          { ...intent, ledgerPosition: 43 },
          { ...intent, ledgerHead: ok(Bytes.recordHash(new Uint8Array(32).fill(0x78))) },
          // Field boundaries are length-prefixed, so moving bytes between fields changes the message.
          { ...intent, workspaceId: 'workspacem', targetMachineId: 'achine' },
        ])
          expect(
            Result.isFailure(
              verifyExecutionIntent(altered, signer.keyBundle.signingPublicKey, signature)
            )
          ).toBe(true);
      })
    );
    for (const malformed of [
      { ...intent, kind: 0 },
      { ...intent, kind: 5 },
      { ...intent, kind: 1, targetMachineId: '' },
      { ...intent, kind: 2, targetMachineId: '' },
      { ...intent, kind: 4, targetMachineId: '' },
      { ...intent, contentDigest: new Uint8Array(31) },
      { ...intent, messageId: 'x'.repeat(1025) },
      { ...intent, ledgerPosition: -1 },
      { ...intent, ledgerPosition: 1.5 },
      { ...intent, ledgerPosition: Number.MAX_SAFE_INTEGER + 1 },
    ])
      expect(Result.isFailure(executionIntentBytes(malformed))).toBe(true);
    await withSigner((signer) =>
      Effect.gen(function* () {
        const signature = yield* signExecutionIntent({ ...intent, signer });
        for (const kind of [1, 2] as const) {
          const emptyTarget = { ...intent, kind, targetMachineId: '' };
          expect(
            Result.isFailure(yield* Effect.result(signExecutionIntent({ ...emptyTarget, signer })))
          ).toBe(true);
          expect(
            Result.isFailure(
              verifyExecutionIntent(emptyTarget, signer.keyBundle.signingPublicKey, signature)
            )
          ).toBe(true);
        }
      })
    );
  });
});

describe('account user ID encoding', () => {
  // Generated independently by Python's RFC 4648 base32, translated to the account
  // alphabet. Frozen with ledger v1: a change here makes shipped ledgers unreadable.
  const vectors = [
    [
      '2w8hg7s65mt3pgj9a1bnwsbcedx48wr',
      '1f1711181f262d343b424950575e656c737a4473000000000000000000000000',
    ],
    [
      'zzzzzzr7mppb7ep1s37xdqf4xfsfj0071reaj',
      '25ffffffff07a5acb3bac1c8cfd6dde4ebf2f900070e1ca90000000000000000',
    ],
  ] as const;

  it.each(vectors)('freezes the bytes and restores %s', (accountId, encoded) => {
    const userId = ok(accountUserId(accountId));
    expect(toHex(userId.toBytes())).toBe(encoded);
    expect(ok(accountIdFromUserId(ok(Bytes.userId(hex(encoded)))))).toBe(accountId);
  });

  it('keeps every supported length and final bit pattern distinct', () => {
    const seen = new Set<string>();
    for (const accountId of [
      '0',
      '00',
      'z',
      'zz',
      'z'.repeat(48),
      'z'.repeat(49),
      '0'.repeat(49),
    ]) {
      const userId = ok(accountUserId(accountId));
      expect(ok(accountIdFromUserId(userId))).toBe(accountId);
      seen.add(toHex(userId.toBytes()));
    }
    expect(seen.size).toBe(7);
  });

  it.each(['', 'z'.repeat(50), 'user-1', 'Abc', 'io', ' abc', 'abc\n'])(
    'refuses %j instead of normalizing it',
    (accountId) => {
      const result = accountUserId(accountId);
      expect(Result.isFailure(result) && result.failure.code).toBe('canonical');
    }
  );

  it('refuses bytes no account ID produces', () => {
    const decoded = (edit: (bytes: Uint8Array) => void) => {
      const bytes = hex('02' + '00'.repeat(31));
      edit(bytes);
      const result = accountIdFromUserId(ok(Bytes.userId(bytes)));
      return Result.isFailure(result) && result.failure.code;
    };
    expect(decoded((b) => (b[0] = 0))).toBe('canonical');
    expect(decoded((b) => (b[0] = 50))).toBe('canonical');
    // Two characters use ten bits: the rest of the second byte must be zero.
    expect(decoded((b) => (b[2] = 1))).toBe('canonical');
    expect(decoded((b) => (b[31] = 1))).toBe('canonical');
  });
});

it('rejects the complete canonical X25519 low-order set, noncanonical aliases, and invalid ML-KEM moduli in X-Wing keys', () => {
  const validPrefix = new Uint8Array(1184).fill(1);
  const withTail = (tail: Uint8Array) => {
    const out = new Uint8Array(1216);
    out.set(validPrefix, 0);
    out.set(tail, 1184);
    return out;
  };
  const rejected = [
    '00'.repeat(32),
    '01' + '00'.repeat(31),
    'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800',
    '5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157',
    ...['ec', 'ed', 'ee'].map((prefix) => prefix + 'ff'.repeat(30) + '7f'),
    '09' + '00'.repeat(30) + '80',
    'ff'.repeat(32),
  ];
  for (const value of rejected)
    expect(Result.isFailure(Bytes.encryptionPublicKey(withTail(hex(value))))).toBe(true);
  const validKey = withTail(hex('09' + '00'.repeat(31)));
  expect(Result.isSuccess(Bytes.encryptionPublicKey(validKey))).toBe(true);
  const badModulus = validKey.slice();
  badModulus[0] = 0x01;
  badModulus[1] = 0x0d; // 0x0d01 = 3329 >= q
  expect(Result.isFailure(Bytes.encryptionPublicKey(badModulus))).toBe(true);
});

describe('ForkClaimResolutionV1 and classifyLedgerClaim (formats-v1 §8.2, §15.1)', () => {
  it('signs, decodes, and verifies ForkClaimResolutionV1 and rejects tampering or invalid fields', async () => {
    const resolver = testDevice(101);
    const other = testDevice(102);
    const genesis = ok(Bytes.genesisHash(new Uint8Array(32).fill(0x10)));
    const targetMachineDeviceId = ok(Bytes.deviceId(new Uint8Array(32).fill(0x20)));
    const conflictSignerDeviceId = ok(Bytes.deviceId(new Uint8Array(32).fill(0x30)));
    const localHead = ok(Bytes.recordHash(new Uint8Array(32).fill(0x40)));
    const claimedHead = ok(Bytes.recordHash(new Uint8Array(32).fill(0x50)));
    const requestId = ok(Bytes.requestId(new Uint8Array(16).fill(0x60)));

    expect(FORK_RESOLUTION_DOMAIN).toBe('lody-e2ee/fork-resolution/v1\0');

    const envelope = await Effect.runPromise(
      signForkClaimResolution({
        workspaceId: 'ws_fork_resolution_1',
        genesis,
        targetMachineDeviceId,
        conflictSignerDeviceId,
        conflictPosition: 7,
        localHead,
        claimedHead,
        requestId,
        signer: resolver.ledgerSigner,
      })
    );

    const decoded = ok(decodeForkClaimResolution(envelope));
    expect(decoded.body.version).toBe(1);
    expect(decoded.body.workspaceId).toBe('ws_fork_resolution_1');
    expect(decoded.body.genesis.equals(genesis)).toBe(true);
    expect(decoded.body.targetMachineDeviceId.equals(targetMachineDeviceId)).toBe(true);
    expect(decoded.body.resolverDeviceId.equals(resolver.deviceId)).toBe(true);
    expect(decoded.body.conflictSignerDeviceId.equals(conflictSignerDeviceId)).toBe(true);
    expect(decoded.body.conflictPosition).toBe(7);
    expect(decoded.body.localHead.equals(localHead)).toBe(true);
    expect(decoded.body.claimedHead.equals(claimedHead)).toBe(true);
    expect(decoded.body.requestId.equals(requestId)).toBe(true);
    expect(decoded.signature.byteLength).toBe(96);

    const verified = ok(verifyForkClaimResolution(envelope, resolver.bundle.signingPublicKey));
    expect(verified.workspaceId).toBe('ws_fork_resolution_1');
    expect(verified.conflictPosition).toBe(7);

    expect(
      Result.isFailure(verifyForkClaimResolution(envelope, other.bundle.signingPublicKey))
    ).toBe(true);

    const badSig = new Uint8Array(envelope);
    badSig[badSig.length - 1] ^= 0x01;
    expect(
      Result.isFailure(verifyForkClaimResolution(badSig, resolver.bundle.signingPublicKey))
    ).toBe(true);

    const alteredBody = ok(
      encodeForkClaimResolutionBody({
        workspaceId: 'ws_fork_resolution_1',
        genesis,
        targetMachineDeviceId,
        resolverDeviceId: resolver.deviceId,
        conflictSignerDeviceId,
        conflictPosition: 8,
        localHead,
        claimedHead,
        requestId,
      })
    );
    const tamperedEnvelope = ok(encodeCbor([alteredBody, decoded.signature]));
    expect(
      Result.isFailure(
        verifyForkClaimResolution(tamperedEnvelope, resolver.bundle.signingPublicKey)
      )
    ).toBe(true);

    expect(
      Result.isFailure(
        encodeForkClaimResolutionBody({
          workspaceId: '',
          genesis,
          targetMachineDeviceId,
          resolverDeviceId: resolver.deviceId,
          conflictSignerDeviceId,
          conflictPosition: 0,
          localHead,
          claimedHead,
          requestId,
        })
      )
    ).toBe(true);
    expect(
      Result.isFailure(
        encodeForkClaimResolutionBody({
          workspaceId: 'a'.repeat(129),
          genesis,
          targetMachineDeviceId,
          resolverDeviceId: resolver.deviceId,
          conflictSignerDeviceId,
          conflictPosition: 0,
          localHead,
          claimedHead,
          requestId,
        })
      )
    ).toBe(true);
    const badUtf8Body = ok(
      encodeCbor([
        1,
        Uint8Array.of(0xff, 0xfe),
        genesis.toBytes(),
        targetMachineDeviceId.toBytes(),
        resolver.deviceId.toBytes(),
        conflictSignerDeviceId.toBytes(),
        0,
        localHead.toBytes(),
        claimedHead.toBytes(),
        requestId.toBytes(),
      ])
    );
    expect(
      Result.isFailure(decodeForkClaimResolution(ok(encodeCbor([badUtf8Body, decoded.signature]))))
    ).toBe(true);

    const bomWorkspaceBytes = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...new TextEncoder().encode('ws_fork_resolution_1'),
    ]);
    const bomBody = ok(
      encodeCbor([
        1,
        bomWorkspaceBytes,
        genesis.toBytes(),
        targetMachineDeviceId.toBytes(),
        resolver.deviceId.toBytes(),
        conflictSignerDeviceId.toBytes(),
        0,
        localHead.toBytes(),
        claimedHead.toBytes(),
        requestId.toBytes(),
      ])
    );
    const decodedBom = ok(decodeForkClaimResolution(ok(encodeCbor([bomBody, decoded.signature]))));
    expect(decodedBom.body.workspaceId).toBe('\uFEFFws_fork_resolution_1');
    expect(decodedBom.body.workspaceId).not.toBe('ws_fork_resolution_1');
  });

  it('classifies ledger claims as match, unknown (behind), or conflict', async () => {
    const owner = testDevice(105);
    const { record: genesisRecord, genesis } = await Effect.runPromise(
      signGenesisRecord({
        signer: owner.ledgerSigner,
        userId: ok(Bytes.userId(new Uint8Array(32).fill(3))),
        membershipId: ok(Bytes.membershipId(new Uint8Array(16).fill(1))),
        initialKey: ok(Bytes.epochKey(new Uint8Array(32).fill(2))),
      })
    );
    const h0 = hashRecordBytes(genesisRecord);
    const v0 = ok(
      verifyLedger({
        anchor: genesis,
        records: [genesisRecord],
        checkpoint: { length: 1, head: h0 },
      })
    );
    const capPrepared = ok(
      prepareLedgerCommand(v0, owner.deviceId, {
        _tag: 'DeclareCapabilities',
        capabilities: [1, 2],
      })
    );
    const capRecord = await Effect.runPromise(signLedgerRecord(capPrepared, owner.ledgerSigner));
    const h1 = hashRecordBytes(capRecord);
    const v1 = ok(
      verifyLedger({
        anchor: genesis,
        records: [genesisRecord, capRecord],
        checkpoint: { length: 2, head: h1 },
      })
    );
    const wrong = ok(Bytes.recordHash(new Uint8Array(32).fill(0xee)));

    expect(ok(classifyLedgerClaim(v1, 0, h0))).toEqual({ status: 'match', localHead: h0 });
    expect(ok(classifyLedgerClaim(v1, 1, h1))).toEqual({ status: 'match', localHead: h1 });
    expect(ok(classifyLedgerClaim(v1, 2, wrong))).toEqual({ status: 'unknown', reason: 'behind' });
    expect(ok(classifyLedgerClaim(v1, 0, wrong))).toEqual({ status: 'conflict', localHead: h0 });
    expect(ok(classifyLedgerClaim(v1, 1, wrong))).toEqual({ status: 'conflict', localHead: h1 });
    expect(Result.isFailure(classifyLedgerClaim(v1, -1, h0))).toBe(true);
  });
});
