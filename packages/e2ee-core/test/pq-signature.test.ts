import { createECDH, createHash, createPrivateKey, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ed25519 } from '@noble/curves/ed25519.js';
const { getPublicKey, Point: EdPoint } = ed25519;
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { shake256 } from '@noble/hashes/sha3.js';
import { sha512 } from '@noble/hashes/sha2.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { Effect, Result } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { importRecoveryIdentity } from '../src/internal/recovery/identity';
import type { RecoveryPrivatePackage } from '../src/internal/recovery/vault';
import {
  COMPOSITE_LABEL,
  COMPOSITE_SIGNATURE_BYTES,
  compositeMessageRepresentative,
  signComposite,
  verifyComposite,
  verifyCompositeSync,
} from '../src/internal/crypto/composite-signature';
import {
  CONTROL_PUBLIC_KEY_BYTES,
  DEVICE_KEY_BUNDLE_BYTES,
  deriveDeviceKeySet,
  deriveSignatureKeys,
  deriveTransportPublicKey,
  deviceIdOf,
  deviceKeyBundle,
  type DerivedSignatureKeys,
} from '../src/internal/crypto/device-keys';
import {
  normalizeP384LowS,
  p384PublicKeyValid,
  p384SignatureFromDer,
  p384SignatureToDer,
  p384SignatureValid,
  deviceSigningInput,
  signDeviceP384,
  verifyDeviceSignature,
  verifyDeviceSignatureEffect,
} from '../src/internal/crypto/p384';
import {
  PQ_SIGNATURE_WASM_BASE64,
  PQ_SIGNATURE_WASM_SHA256,
} from '../src/internal/crypto/pq-signature-wasm.generated';
import {
  MLDSA65_SIGNATURE_BYTES,
  providePqSignatureWasmModule,
  pqSignatureWasmActive,
  resetPqSignatureWasmForTests,
  wasmMlDsa65PublicKey,
  wasmMlDsa65Sign,
  wasmMlDsa65Verify,
  wasmP384Key,
} from '../src/internal/crypto/pq-signature-wasm';
import { deriveXWingPublicKey } from '../src/internal/crypto/xwing';
import hpke from './hpke-vector.json';
import boundary from './pq-boundary-vector.json';
import independent from './pq-signature-vector.json';
import rfc from './rfc10073-composite-vector.json';

const fromHex = (value: string) => new Uint8Array(Buffer.from(value, 'hex'));
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const text = (value: string) => new TextEncoder().encode(value);
const N =
  0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n;
const P =
  0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffeffffffff0000000000000000ffffffffn;
const HALF_N = (N - 1n) / 2n;
const big = (bytes: Uint8Array) => BigInt(`0x${toHex(bytes) || '0'}`);
const be48 = (value: bigint) => fromHex(value.toString(16).padStart(96, '0'));
const packagedWasm = new URL('../wasm/pq-signature/pq_signature.wasm', import.meta.url);

const SEED = fromHex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');
const TRANSPORT_SEED = fromHex('a0'.repeat(32));
const ENCRYPTION_SEED = fromHex('5e'.repeat(32));
const LEDGER_CTX = text('lody-e2ee/sig/v2\0');

const verifyDeviceP384 = (...input: Parameters<typeof verifyDeviceSignature>) =>
  Effect.fromResult(verifyDeviceSignature(...input));
const failureCode = async <A, E extends { readonly code: string }>(effect: Effect.Effect<A, E>) =>
  (await Effect.runPromise(Effect.flip(effect))).code;

function referenceP384(seed: Uint8Array, info: string) {
  const c = big(hkdf(sha512, seed, undefined, text(info), 56));
  const d = be48((c % (N - 1n)) + 1n);
  const ecdh = createECDH('secp384r1');
  ecdh.setPrivateKey(d);
  return { d, publicKey: new Uint8Array(ecdh.getPublicKey()) };
}

function ecdsaPublicKey(point: Uint8Array) {
  return createPublicKey({
    key: {
      kty: 'EC',
      crv: 'P-384',
      x: Buffer.from(point.subarray(1, 49)).toString('base64url'),
      y: Buffer.from(point.subarray(49)).toString('base64url'),
    },
    format: 'jwk',
  });
}

let derived: DerivedSignatureKeys | undefined;
const keys = async () => (derived ??= await Effect.runPromise(deriveSignatureKeys(SEED)));

afterEach(() => resetPqSignatureWasmForTests());

describe('signature-key WebAssembly module', () => {
  it('embeds exactly the packaged module recorded by its reproducible build', () => {
    const bytes = Buffer.from(PQ_SIGNATURE_WASM_BASE64, 'base64');
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(PQ_SIGNATURE_WASM_SHA256);
    expect(readFileSync(packagedWasm)).toEqual(bytes);
    expect(pqSignatureWasmActive()).toBe(true);
  });

  it('fails closed without a working module: no key derivation, signing or verification', async () => {
    const k = await keys();
    const message = text('record');
    const signature = await Effect.runPromise(
      signComposite({ signatureSeed: SEED, controlP384Key: k.controlP384Key }, LEDGER_CTX, message)
    );
    resetPqSignatureWasmForTests();
    providePqSignatureWasmModule(new WebAssembly.Module(fromHex('0061736d01000000')));
    expect(pqSignatureWasmActive()).toBe(false);
    expect(await failureCode(deriveSignatureKeys(SEED))).toBe('native-unavailable');
    expect(Result.isFailure(deriveTransportPublicKey(TRANSPORT_SEED))).toBe(true);
    expect(
      await failureCode(
        signComposite(
          { signatureSeed: SEED, controlP384Key: k.controlP384Key },
          LEDGER_CTX,
          message
        )
      )
    ).toBe('native-unavailable');
    expect(
      await failureCode(verifyComposite(k.controlPublicKey, LEDGER_CTX, message, signature))
    ).toBe('native-unavailable');
    const recovery = await Effect.runPromise(
      Effect.flip(
        importRecoveryIdentity({
          signatureSeed: SEED,
          encryptionPrivate: new Uint8Array(32).fill(4),
          transportPrivate: new Uint8Array(48).fill(5),
          credentialSecret: new Uint8Array(32).fill(6),
        } as RecoveryPrivatePackage)
      )
    );
    expect(recovery).toMatchObject({ code: 'wasm-unavailable' });
  });
  it('uses a bundler-compiled module where compiling from bytes is forbidden (workerd)', async () => {
    const compiled = new WebAssembly.Module(readFileSync(packagedWasm));
    const Original = WebAssembly.Module;
    resetPqSignatureWasmForTests();
    (WebAssembly as { Module: unknown }).Module = function () {
      throw new WebAssembly.CompileError('Wasm code generation disallowed by embedder');
    };
    try {
      expect(pqSignatureWasmActive()).toBe(false);
      expect(await failureCode(deriveSignatureKeys(SEED))).toBe('native-unavailable');
      providePqSignatureWasmModule(compiled);
      expect(pqSignatureWasmActive()).toBe(true);
      const derivedKeys = await Effect.runPromise(deriveSignatureKeys(SEED));
      expect(derivedKeys.controlPublicKey).toEqual((await keys()).controlPublicKey);
    } finally {
      (WebAssembly as { Module: unknown }).Module = Original;
    }
  });
});

describe('signature-key module memory hygiene', () => {
  it('leaves no seed-derived secret in module memory after pqsig_wipe', () => {
    const ex = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(packagedWasm)))
      .exports as Record<string, Function> & { memory: WebAssembly.Memory };
    const run = (parts: Uint8Array[], op: () => number) => {
      const total = parts.reduce((sum, part) => sum + part.length, 0);
      const at = ex.pqsig_input!(total) as number;
      let offset = at;
      for (const part of parts) {
        new Uint8Array(ex.memory.buffer).set(part, offset);
        offset += part.length;
      }
      expect(op()).toBe(1);
    };
    const prk = (seed: Uint8Array) => hmac(sha512, new Uint8Array(64), seed);
    const xi = hkdf(sha512, SEED, undefined, text('lody-e2ee/key/control-ml-dsa-65/v1\0'), 32);
    const expanded = shake256(new Uint8Array([...xi, 6, 5]), { dkLen: 128 });
    const scalars = (['control-p384', 'device-p384'] as const).map((name) => {
      const c = big(hkdf(sha512, SEED, undefined, text(`lody-e2ee/key/${name}/v1\0`), 56));
      return be48((c % (N - 1n)) + 1n);
    });
    const secrets: Record<string, Uint8Array> = {
      seed: SEED,
      prk: prk(SEED),
      xi,
      rhoPrime: expanded.slice(32, 96),
      K: expanded.slice(96, 128),
      ...Object.fromEntries(
        scalars.flatMap((d, i) => [
          [`d${i} big-endian`, d],
          [`d${i} little-endian`, d.slice().reverse()],
        ])
      ),
    };
    const present = () => {
      const memory = Buffer.from(ex.memory.buffer);
      return Object.keys(secrets).filter((name) => memory.includes(Buffer.from(secrets[name]!)));
    };
    for (const purpose of [0, 1]) run([SEED], () => ex.pqsig_p384_key!(purpose) as number);
    run([SEED], () => ex.pqsig_mldsa_public_key!() as number);
    const ctx = text('lody-e2ee/sig/v2\0');
    run(
      [SEED, new Uint8Array(32).fill(3), ctx, text('m')],
      () => ex.pqsig_mldsa_sign!(ctx.length) as number
    );
    expect(present().length).toBeGreaterThan(0);
    ex.pqsig_wipe!();
    expect(present()).toEqual([]);
  });

  it('wipes more stack than any seed operation uses', () => {
    const module = new WebAssembly.Module(readFileSync(packagedWasm));
    const STACK_BYTES = 1024 * 1024;
    /** Lowest stack address `op` writes; the stack grows down from STACK_BYTES. */
    const deepest = (input: Uint8Array, op: (ex: Record<string, Function>) => unknown) => {
      const ex = new WebAssembly.Instance(module).exports as Record<string, Function> & {
        memory: WebAssembly.Memory;
      };
      const at = ex.pqsig_input!(input.length) as number;
      expect(at).toBeGreaterThanOrEqual(STACK_BYTES);
      new Uint8Array(ex.memory.buffer).set(input, at);
      new Uint8Array(ex.memory.buffer).fill(0xa5, 0, STACK_BYTES);
      op(ex);
      return new Uint8Array(ex.memory.buffer).findIndex((byte) => byte !== 0xa5);
    };
    const wiped = deepest(new Uint8Array(1), (ex) => ex.pqsig_wipe!());
    const ctx = text('lody-e2ee/sig/v2\0');
    const signing = new Uint8Array([...SEED, ...new Uint8Array(32).fill(3), ...ctx, 1]);
    for (const [name, used] of Object.entries({
      publicKey: deepest(SEED, (ex) => expect(ex.pqsig_mldsa_public_key!()).toBe(1)),
      sign: deepest(signing, (ex) => expect(ex.pqsig_mldsa_sign!(ctx.length)).toBe(1)),
      p384: deepest(SEED, (ex) => expect(ex.pqsig_p384_key!(0)).toBe(1)),
      ed25519: deepest(SEED, (ex) => expect(ex.pqsig_ed25519_public_key!()).toBe(1)),
    }))
      expect(used, name).toBeGreaterThan(wiped);
  });
});

describe('ML-DSA-65 against RFC 10073 and an independent implementation', () => {
  it('verifies the RFC 10073 ML-DSA-65 signatures with empty and non-empty context', () => {
    const v = rfc.mldsa65;
    const pk = fromHex(v.pk);
    const m = fromHex(rfc.m);
    const ctx = fromHex(rfc.ctx);
    expect(wasmMlDsa65Verify(pk, fromHex(v.s), new Uint8Array(), m)).toBe(true);
    expect(wasmMlDsa65Verify(pk, fromHex(v.sWithContext), ctx, m)).toBe(true);
    expect(wasmMlDsa65Verify(pk, fromHex(v.sWithContext), new Uint8Array(), m)).toBe(false);
    expect(ml_dsa65.keygen(fromHex(v.sk)).publicKey).toEqual(pk);
  });

  it('derives ξ with HKDF-SHA-512 and matches @noble/post-quantum keys and signatures', () => {
    const xi = hkdf(sha512, SEED, undefined, text('lody-e2ee/key/control-ml-dsa-65/v1\0'), 32);
    const reference = ml_dsa65.keygen(xi);
    expect(wasmMlDsa65PublicKey(SEED)).toEqual(reference.publicKey);

    const message = text('ledger body');
    const deterministic = wasmMlDsa65Sign(SEED, new Uint8Array(32), COMPOSITE_LABEL, message)!;
    expect(deterministic).toEqual(
      ml_dsa65.sign(message, reference.secretKey, {
        context: COMPOSITE_LABEL,
        extraEntropy: false,
      })
    );
    const rnd = fromHex('77'.repeat(32));
    const hedged = wasmMlDsa65Sign(SEED, rnd, COMPOSITE_LABEL, message)!;
    expect(hedged).toEqual(
      ml_dsa65.sign(message, reference.secretKey, { context: COMPOSITE_LABEL, extraEntropy: rnd })
    );
    expect(hedged).not.toEqual(deterministic);
    expect(
      ml_dsa65.verify(hedged, message, reference.publicKey, { context: COMPOSITE_LABEL })
    ).toBe(true);
  });
});

describe('published boundary vectors (pq-boundary-vector.json)', () => {
  it.each(boundary.mldsa65Verify)('ML-DSA-65 $name: valid = $valid', (v) => {
    const key = fromHex(boundary.mldsa65Keys[v.pk]!);
    expect(wasmMlDsa65Verify(key, fromHex(v.sig), fromHex(v.ctx), fromHex(v.msg))).toBe(v.valid);
  });

  it('accepts exactly the P-384 points an independent model accepts', () => {
    const accepts = (xy: string) => p384PublicKeyValid(fromHex(`04${xy}`));
    expect(boundary.p384PublicKeysXY.valid.filter((xy) => !accepts(xy))).toEqual([]);
    expect(boundary.p384PublicKeysXY.invalid.filter(accepts)).toEqual([]);
  });
});

describe('P-384 and transport key derivation', () => {
  it('reduces HKDF-SHA-512 output to d = (c mod (n − 1)) + 1 and emits WebKit-compatible PKCS#8', () => {
    for (const [purpose, info] of [
      ['control', 'lody-e2ee/key/control-p384/v1\0'],
      ['device', 'lody-e2ee/key/device-p384/v1\0'],
    ] as const) {
      const reference = referenceP384(SEED, info);
      const key = wasmP384Key(SEED, purpose)!;
      expect(key.publicKey).toEqual(reference.publicKey);
      const nodePkcs8 = createPrivateKey({
        key: {
          kty: 'EC',
          crv: 'P-384',
          d: Buffer.from(reference.d).toString('base64url'),
          x: Buffer.from(reference.publicKey.subarray(1, 49)).toString('base64url'),
          y: Buffer.from(reference.publicKey.subarray(49)).toString('base64url'),
        },
        format: 'jwk',
      }).export({ type: 'pkcs8', format: 'der' });
      expect(key.pkcs8).toEqual(new Uint8Array(nodePkcs8));
    }
  });

  it('derives the same keys and deviceId every time, with distinct control and device points', async () => {
    const a = await keys();
    const b = await Effect.runPromise(deriveSignatureKeys(SEED));
    expect(b.controlPublicKey).toEqual(a.controlPublicKey);
    expect(b.signingPublicKey).toEqual(a.signingPublicKey);
    expect(a.controlP384Key.extractable).toBe(false);
    expect(a.deviceP384Key.extractable).toBe(false);
    expect(a.controlPublicKey.length).toBe(CONTROL_PUBLIC_KEY_BYTES);
    expect(a.controlPublicKey.subarray(1952)).not.toEqual(a.signingPublicKey);

    const transport = Result.getOrThrow(deriveTransportPublicKey(TRANSPORT_SEED));
    expect(transport).toEqual(getPublicKey(TRANSPORT_SEED));
    const bundle = Result.getOrThrow(
      deviceKeyBundle({
        controlPublicKey: a.controlPublicKey,
        signingPublicKey: a.signingPublicKey,
        encryptionPublicKey: deriveXWingPublicKey(ENCRYPTION_SEED),
        transportPublicKey: transport,
      })
    );
    const all = [
      bundle.controlPublicKey,
      bundle.signingPublicKey,
      bundle.encryptionPublicKey,
      bundle.transportPublicKey,
    ];
    expect(all.reduce((sum, part) => sum + part.length, 0)).toBe(DEVICE_KEY_BUNDLE_BYTES);
    expect(DEVICE_KEY_BUNDLE_BYTES).toBe(3394);
    const expected = createHash('sha256').update(text('lody-e2ee/device-id/v1\0'));
    for (const part of all) expected.update(part);
    expect(toHex(deviceIdOf(bundle))).toBe(expected.digest('hex'));

    const otherTransport = Result.getOrThrow(deriveTransportPublicKey(fromHex('a1'.repeat(32))));
    const replaced = Result.getOrThrow(
      deviceKeyBundle({ ...bundle, transportPublicKey: otherTransport })
    );
    expect(deviceIdOf(replaced)).not.toEqual(deviceIdOf(bundle));
  });

  it('rejects bundles that reuse the control P-384 point as the device key or carry invalid keys', async () => {
    const a = await keys();
    const base = {
      controlPublicKey: a.controlPublicKey,
      signingPublicKey: a.signingPublicKey,
      encryptionPublicKey: deriveXWingPublicKey(ENCRYPTION_SEED),
      transportPublicKey: getPublicKey(TRANSPORT_SEED),
    };
    const invalid = (input: Record<string, unknown>) =>
      Result.isFailure(deviceKeyBundle({ ...base, ...input }));
    expect(invalid({})).toBe(false);
    expect(invalid({ signingPublicKey: a.controlPublicKey.slice(1952) })).toBe(true);
    expect(
      invalid({ signingPublicKey: a.signingPublicKey.map((b, i) => (i === 96 ? b ^ 1 : b)) })
    ).toBe(true);
    expect(invalid({ controlPublicKey: a.controlPublicKey.subarray(0, 2048) })).toBe(true);
    expect(invalid({ encryptionPublicKey: new Uint8Array(1216).fill(0xff) })).toBe(true);
    expect(invalid({ transportPublicKey: new Uint8Array(31) })).toBe(true);
  });

  it('admits only transport keys every rotation can address: canonical prime-order Ed25519 points', async () => {
    const a = await keys();
    const base = {
      controlPublicKey: a.controlPublicKey,
      signingPublicKey: a.signingPublicKey,
      encryptionPublicKey: deriveXWingPublicKey(ENCRYPTION_SEED),
    };
    const admitted = (transportPublicKey: Uint8Array) =>
      Result.isSuccess(deviceKeyBundle({ ...base, transportPublicKey }));
    expect(admitted(getPublicKey(TRANSPORT_SEED))).toBe(true);
    const le = (value: bigint) => fromHex(value.toString(16).padStart(64, '0')).reverse();
    const p = 2n ** 255n - 19n;
    expect(admitted(le(1n))).toBe(false);
    expect(admitted(new Uint8Array(32))).toBe(false);
    expect(admitted(le(p + 1n))).toBe(false);
    const negativeZero = le(1n);
    negativeZero[31]! |= 0x80;
    expect(admitted(negativeZero)).toBe(false);
    expect(admitted(le(2n))).toBe(false);
    const torsion = EdPoint.fromBytes(
      fromHex('c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a')
    );
    const mixed = EdPoint.fromBytes(getPublicKey(TRANSPORT_SEED)).add(torsion);
    expect(admitted(mixed.toBytes())).toBe(false);
  });
});

describe('composite control signature (RFC 10073 id-MLDSA65-ECDSA-P384-SHA512)', () => {
  const v = rfc.mldsa65EcdsaP384;
  const rfcSignature = (der: string) => {
    const bytes = fromHex(der);
    const ecdsaDer = bytes.subarray(MLDSA65_SIGNATURE_BYTES);
    const raw = p384SignatureFromDer(ecdsaDer)!;
    expect(p384SignatureToDer(raw)).toEqual(ecdsaDer);
    const lody = new Uint8Array(COMPOSITE_SIGNATURE_BYTES);
    lody.set(bytes.subarray(0, MLDSA65_SIGNATURE_BYTES), 0);
    lody.set(raw, MLDSA65_SIGNATURE_BYTES);
    return lody;
  };

  it('verifies both RFC 10073 vectors after DER to r||s conversion and low-S normalization', async () => {
    const pk = fromHex(v.pk);
    const m = fromHex(rfc.m);
    for (const [hex, ctx] of [
      [v.s, new Uint8Array()],
      [v.sWithContext, fromHex(rfc.ctx)],
    ] as const) {
      const converted = rfcSignature(hex);
      const ecdsa = converted.subarray(MLDSA65_SIGNATURE_BYTES);
      const normalized = converted.slice();
      normalized.set(normalizeP384LowS(ecdsa), MLDSA65_SIGNATURE_BYTES);
      await Effect.runPromise(verifyComposite(pk, ctx, m, normalized));
      if (!p384SignatureValid(ecdsa))
        expect(await failureCode(verifyComposite(pk, ctx, m, converted))).toBe('bad-signature');
      expect(await failureCode(verifyComposite(pk, text('other'), m, normalized))).toBe(
        'bad-signature'
      );
    }
  });

  it('caches a successful asynchronous verification only for the bytes it verified, even if the caller rewrites them during the WebCrypto wait', async () => {
    const k = await keys();
    const original = text('ledger record body: genuine');
    const forged = text('ledger record body: FORGED!');
    const signature = await Effect.runPromise(
      signComposite({ signatureSeed: SEED, controlP384Key: k.controlP384Key }, LEDGER_CTX, original)
    );
    const message = original.slice();
    const subtle = globalThis.crypto.subtle;
    const importKey = subtle.importKey.bind(subtle);
    const spy = vi.spyOn(subtle, 'importKey').mockImplementationOnce(((
      ...args: Parameters<SubtleCrypto['importKey']>
    ) => {
      message.set(forged);
      return importKey(...args);
    }) as SubtleCrypto['importKey']);
    try {
      await Effect.runPromise(verifyComposite(k.controlPublicKey, LEDGER_CTX, message, signature));
    } finally {
      spy.mockRestore();
    }
    expect(message).toEqual(forged);
    expect(
      Result.isFailure(verifyCompositeSync(k.controlPublicKey, LEDGER_CTX, forged, signature))
    ).toBe(true);
    expect(
      Result.isSuccess(verifyCompositeSync(k.controlPublicKey, LEDGER_CTX, original, signature))
    ).toBe(true);
  });

  it('reuses cached P-384 CryptoKeys across distinct messages and hits the verifiedComposite cache on repeat async verification', async () => {
    const k = await keys();
    const m1 = text('cached-key-msg-1');
    const m2 = text('cached-key-msg-2');
    const s1 = await Effect.runPromise(
      signComposite({ signatureSeed: SEED, controlP384Key: k.controlP384Key }, LEDGER_CTX, m1)
    );
    const s2 = await Effect.runPromise(
      signComposite({ signatureSeed: SEED, controlP384Key: k.controlP384Key }, LEDGER_CTX, m2)
    );
    const subtle = globalThis.crypto.subtle;
    const importSpy = vi.spyOn(subtle, 'importKey');
    const verifySpy = vi.spyOn(subtle, 'verify');
    try {
      await Effect.runPromise(verifyComposite(k.controlPublicKey, LEDGER_CTX, m1, s1));
      const importsAfterFirst = importSpy.mock.calls.length;
      const verifiesAfterFirst = verifySpy.mock.calls.length;
      await Effect.runPromise(verifyComposite(k.controlPublicKey, LEDGER_CTX, m2, s2));
      expect(importSpy.mock.calls.length).toBe(importsAfterFirst);
      expect(verifySpy.mock.calls.length).toBe(verifiesAfterFirst + 1);
      await Effect.runPromise(verifyComposite(k.controlPublicKey, LEDGER_CTX, m2, s2));
      expect(verifySpy.mock.calls.length).toBe(verifiesAfterFirst + 1);
      resetPqSignatureWasmForTests();
      providePqSignatureWasmModule(
        new WebAssembly.Module(Uint8Array.of(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00))
      );
      try {
        expect(await failureCode(verifyComposite(k.controlPublicKey, LEDGER_CTX, m2, s2))).toBe(
          'native-unavailable'
        );
        const syncRes = verifyCompositeSync(k.controlPublicKey, LEDGER_CTX, m2, s2);
        expect(Result.isFailure(syncRes) && syncRes.failure.code).toBe('native-unavailable');
      } finally {
        resetPqSignatureWasmForTests();
      }
    } finally {
      importSpy.mockRestore();
      verifySpy.mockRestore();
    }
  });

  it('signs over M′ with the label as ML-DSA context and verifies only intact signatures', async () => {
    const k = await keys();
    const message = text('ledger record body');
    const signature = await Effect.runPromise(
      signComposite({ signatureSeed: SEED, controlP384Key: k.controlP384Key }, LEDGER_CTX, message)
    );
    expect(signature.length).toBe(3405);
    await Effect.runPromise(verifyComposite(k.controlPublicKey, LEDGER_CTX, message, signature));

    const representative = compositeMessageRepresentative(LEDGER_CTX, message)!;
    expect(toHex(representative.subarray(0, 65))).toBe(
      toHex(text('CompositeAlgorithmSignatures2025COMPSIG-MLDSA65-ECDSA-P384-SHA512'))
    );
    expect(
      ml_dsa65.verify(
        signature.subarray(0, 3309),
        representative,
        k.controlPublicKey.subarray(0, 1952),
        {
          context: COMPOSITE_LABEL,
        }
      )
    ).toBe(true);
    expect(
      verify(
        'sha384',
        representative,
        { key: ecdsaPublicKey(k.controlPublicKey.subarray(1952)), dsaEncoding: 'ieee-p1363' },
        signature.subarray(3309)
      )
    ).toBe(true);

    const tamper = (index: number) => signature.map((b, i) => (i === index ? b ^ 1 : b));
    for (const bad of [tamper(0), tamper(3308), tamper(3309), tamper(3404)])
      expect(await failureCode(verifyComposite(k.controlPublicKey, LEDGER_CTX, message, bad))).toBe(
        'bad-signature'
      );
    const highS = signature.slice();
    const s = big(signature.subarray(3357));
    highS.set(be48(N - s), 3357);
    expect(await failureCode(verifyComposite(k.controlPublicKey, LEDGER_CTX, message, highS))).toBe(
      'bad-signature'
    );
    expect(
      await failureCode(
        verifyComposite(k.controlPublicKey, text('lody-e2ee/sig/v1\0'), message, signature)
      )
    ).toBe('bad-signature');
    const swapped = k.controlPublicKey.slice();
    swapped.set(k.signingPublicKey, 1952);
    expect(await failureCode(verifyComposite(swapped, LEDGER_CTX, message, signature))).toBe(
      'bad-signature'
    );
  });
});

describe('device P-384 signatures and strict input checks', () => {
  const DOMAIN = text('lody-e2ee/test-object/v1\0');

  it('always emits low-S over domain || encoding, and rejects the high-S twin that OpenSSL accepts', async () => {
    const k = await keys();
    const node = ecdsaPublicKey(k.signingPublicKey);
    for (let i = 0; i < 32; i++) {
      const encoding = Uint8Array.of(i);
      const signature = await Effect.runPromise(signDeviceP384(k.deviceP384Key, DOMAIN, encoding));
      expect(p384SignatureValid(signature)).toBe(true);
      await Effect.runPromise(verifyDeviceP384(k.signingPublicKey, DOMAIN, encoding, signature));
      const high = signature.slice();
      high.set(be48(N - big(signature.subarray(48))), 48);
      const input = new Uint8Array([...DOMAIN, ...encoding]);
      expect(verify('sha384', input, { key: node, dsaEncoding: 'ieee-p1363' }, high)).toBe(true);
      expect(await failureCode(verifyDeviceP384(k.signingPublicKey, DOMAIN, encoding, high))).toBe(
        'bad-signature'
      );
      expect(normalizeP384LowS(high)).toEqual(signature);
    }
    const signature = await Effect.runPromise(signDeviceP384(k.deviceP384Key, DOMAIN, text('x')));
    expect(
      await failureCode(
        verifyDeviceP384(k.signingPublicKey, text('lody-e2ee/other/v1\0'), text('x'), signature)
      )
    ).toBe('bad-signature');
  });

  it('rejects malformed public keys before any library sees them', async () => {
    const k = await keys();
    const good = k.signingPublicKey;
    const signature = await Effect.runPromise(signDeviceP384(k.deviceP384Key, DOMAIN, text('x')));
    const withX = (x: bigint) => {
      const out = good.slice();
      out.set(be48(x), 1);
      return out;
    };
    const cases: Uint8Array[] = [
      good.subarray(0, 96),
      new Uint8Array([...good, 0]),
      Uint8Array.of(0),
      new Uint8Array([0x02, ...good.subarray(1, 49)]),
      good.map((b, i) => (i === 0 ? 0x06 : b)),
      good.map((b, i) => (i === 96 ? b ^ 1 : b)),
      withX(P),
      withX(2n ** 384n - 1n),
      new Uint8Array(97).fill(0).map((_, i) => (i === 0 ? 4 : 0)),
    ];
    expect(p384PublicKeyValid(good)).toBe(true);
    for (const key of cases) {
      expect(p384PublicKeyValid(key)).toBe(false);
      expect(await failureCode(verifyDeviceP384(key, DOMAIN, text('x'), signature))).toBe(
        'invalid-key'
      );
    }
  });

  it('verifies on the hot path against the key and bytes captured when it was called', async () => {
    const k = await keys();
    const signature = await Effect.runPromise(signDeviceP384(k.deviceP384Key, DOMAIN, text('x')));
    const publicKey = new Uint8Array(k.signingPublicKey);
    const encoding = text('x');
    const verifying = verifyDeviceSignatureEffect(publicKey, DOMAIN, encoding, signature);
    const other = createECDH('secp384r1');
    other.generateKeys();
    publicKey.set(other.getPublicKey());
    encoding.fill(0);
    signature.fill(1);
    await Effect.runPromise(
      verifyDeviceSignatureEffect(k.signingPublicKey, DOMAIN, text('x'), signature).pipe(
        Effect.flip
      )
    );
    await Effect.runPromise(verifying);
  });

  it('accepts exactly 1 ≤ r < n and 1 ≤ s ≤ (n − 1)/2', async () => {
    const k = await keys();
    const sig = (r: bigint, s: bigint) => new Uint8Array([...be48(r), ...be48(s)]);
    expect(p384SignatureValid(sig(1n, 1n))).toBe(true);
    expect(p384SignatureValid(sig(N - 1n, HALF_N))).toBe(true);
    for (const [r, s] of [
      [0n, 1n],
      [N, 1n],
      [2n ** 384n - 1n, 1n],
      [1n, 0n],
      [1n, HALF_N + 1n],
      [1n, N - 1n],
      [1n, N],
    ] as const) {
      expect(p384SignatureValid(sig(r, s))).toBe(false);
      expect(
        await failureCode(verifyDeviceP384(k.signingPublicKey, DOMAIN, text('x'), sig(r, s)))
      ).toBe('bad-signature');
    }
    expect(p384SignatureValid(new Uint8Array(95))).toBe(false);
  });

  it('converts DER only in its strict minimal form', () => {
    const raw = new Uint8Array([...be48(0x80n), ...be48(1n)]);
    const der = p384SignatureToDer(raw)!;
    expect(toHex(der)).toBe('3007020200800201' + '01');
    expect(p384SignatureFromDer(der)).toEqual(raw);
    for (const bad of Object.values({
      nonMinimalLeadingZero: '30080203000080020101',
      negativeR: '3006020180020101',
      trailingByte: '3006020101020101' + '00',
      longFormLengthBelow128: '308106020101020101',
      zeroR: '3006020100020101',
    }))
      expect(p384SignatureFromDer(fromHex(bad))).toBeNull();
    expect(p384SignatureToDer(new Uint8Array(96))).toBeNull();
  });
});

describe('independent pq-signature vectors', () => {
  const seeds = new Map(independent.seedDerivations.map((entry) => [entry.name, entry]));
  const seedOf = (name: string) => seeds.get(name)!;

  it('derives every seed vector: ML-DSA-65, both P-384 keys with PKCS#8, and the control key', async () => {
    expect(independent.seedDerivations).toHaveLength(5);
    for (const v of independent.seedDerivations) {
      const seed = fromHex(v.signatureSeed);
      expect(toHex(wasmMlDsa65PublicKey(seed)!), v.name).toBe(v.controlMlDsa65PublicKey);
      const control = wasmP384Key(seed, 'control')!;
      const device = wasmP384Key(seed, 'device')!;
      expect(toHex(control.publicKey), v.name).toBe(v.controlP384PublicKey);
      expect(toHex(control.pkcs8), v.name).toBe(v.controlP384Pkcs8);
      expect(toHex(device.publicKey), v.name).toBe(v.deviceP384PublicKey);
      expect(toHex(device.pkcs8), v.name).toBe(v.deviceP384Pkcs8);
      const derivedKeys = await Effect.runPromise(deriveSignatureKeys(seed));
      expect(toHex(derivedKeys.controlPublicKey), v.name).toBe(v.controlPublicKey);
      expect(toHex(derivedKeys.signingPublicKey), v.name).toBe(v.deviceP384PublicKey);
    }
  });

  it('derives the complete key set and deviceId from the three seeds', () => {
    for (const v of independent.deviceIds) {
      // encryptionPublicKeySource names the hpke-vector key pair the vector used.
      const encryptionSeed = v.encryptionPublicKeySource.includes('epoch.pkR')
        ? hpke.epoch.skR
        : hpke.xwing.skR;
      const set = Result.getOrThrow(
        deriveDeviceKeySet({
          signatureSeed: fromHex(seedOf(v.keyName).signatureSeed),
          encryptionSeed: fromHex(encryptionSeed),
          transportSeed: fromHex(v.transportSeed),
        })
      );
      expect(toHex(set.bundle.encryptionPublicKey), v.name).toBe(v.encryptionPublicKey);
      expect(toHex(set.deviceId), v.name).toBe(v.deviceId);
    }
    expect(
      Result.isFailure(
        deriveDeviceKeySet({
          signatureSeed: SEED,
          encryptionSeed: new Uint8Array(31),
          transportSeed: SEED,
        })
      )
    ).toBe(true);
  });

  it('computes both deviceIds from transport seeds and key bundles', () => {
    for (const v of independent.deviceIds) {
      const transport = Result.getOrThrow(deriveTransportPublicKey(fromHex(v.transportSeed)));
      expect(toHex(transport), v.name).toBe(v.transportPublicKey);
      const bundle = Result.getOrThrow(
        deviceKeyBundle({
          controlPublicKey: fromHex(v.controlPublicKey),
          signingPublicKey: fromHex(v.signingPublicKey),
          encryptionPublicKey: fromHex(v.encryptionPublicKey),
          transportPublicKey: transport,
        })
      );
      expect(v.keyBundleBytesLength).toBe(DEVICE_KEY_BUNDLE_BYTES);
      expect(toHex(deviceIdOf(bundle)), v.name).toBe(v.deviceId);
    }
  });

  it('builds the same M′, reproduces the deterministic ML-DSA component and verifies every composite vector', async () => {
    for (const v of independent.compositeSignatures) {
      const key = v.keyName === undefined ? undefined : seedOf(v.keyName);
      const controlPublicKey = key?.controlPublicKey ?? v.controlPublicKey!;
      const ctx = fromHex(v.ctx);
      const message = fromHex(v.message);
      const representative = compositeMessageRepresentative(ctx, message)!;
      expect(toHex(representative), v.name).toBe(v.messageRepresentative);
      const signature = fromHex(v.signature);
      expect(p384SignatureValid(signature.subarray(MLDSA65_SIGNATURE_BYTES)), v.name).toBe(true);
      if (key)
        expect(
          toHex(
            wasmMlDsa65Sign(
              fromHex(key.signatureSeed),
              new Uint8Array(32),
              COMPOSITE_LABEL,
              representative
            )!
          ),
          v.name
        ).toBe(v.signature.slice(0, 2 * MLDSA65_SIGNATURE_BYTES));
      await Effect.runPromise(verifyComposite(fromHex(controlPublicKey), ctx, message, signature));
    }
  });

  it('converts the RFC 10073 interop cases between DER and r||s and verifies the low-S form', async () => {
    const interop = independent.rfc10073Interop;
    const pk = fromHex(interop.controlPublicKey);
    const message = fromHex(interop.message);
    for (const v of interop.cases) {
      const der = fromHex(v.rfcSignatureDer).subarray(MLDSA65_SIGNATURE_BYTES);
      const raw = p384SignatureFromDer(der)!;
      expect(toHex(raw), v.name).toBe(v.lodySignatureRaw.slice(2 * MLDSA65_SIGNATURE_BYTES));
      expect(p384SignatureToDer(raw)).toEqual(der);
      expect(toHex(normalizeP384LowS(raw)), v.name).toBe(
        v.lodySignatureLowS.slice(2 * MLDSA65_SIGNATURE_BYTES)
      );
      const ctx = fromHex(v.ctx);
      expect(toHex(compositeMessageRepresentative(ctx, message)!)).toBe(v.messageRepresentative);
      const verdict = async (signature: string) =>
        Result.isSuccess(
          await Effect.runPromise(
            Effect.result(verifyComposite(pk, ctx, message, fromHex(signature)))
          )
        );
      expect(await verdict(v.lodySignatureRaw), v.name).toBe(v.lodyAcceptsRaw);
      expect(await verdict(v.lodySignatureLowS), v.name).toBe(v.lodyAcceptsLowS);
    }
  });

  it('verifies every device signature vector over domain || encoding', async () => {
    for (const v of independent.deviceSignatures) {
      const publicKey =
        v.keyName === undefined ? v.publicKey! : seedOf(v.keyName).deviceP384PublicKey;
      expect(toHex(deviceSigningInput(fromHex(v.domain), fromHex(v.encoding)))).toBe(
        v.signingInput
      );
      await Effect.runPromise(
        verifyDeviceP384(
          fromHex(publicKey),
          fromHex(v.domain),
          fromHex(v.encoding),
          fromHex(v.signature)
        )
      );
    }
  });

  it('accepts the s = (n − 1)/2 boundary and rejects its (n + 1)/2 twin only by low-S', async () => {
    const boundary = (signature: Uint8Array) => big(signature.subarray(48)) === HALF_N;
    const device = independent.deviceSignatures.find((v) => v.name === 'low-s-exact-half-n')!;
    const composite = independent.compositeSignatures.find((v) => v.name === 'low-s-exact-half-n')!;
    expect(boundary(fromHex(device.signature))).toBe(true);
    expect(boundary(fromHex(composite.signature).subarray(MLDSA65_SIGNATURE_BYTES))).toBe(true);
    const twin = independent.invalidCases.invalidDeviceSignatures.find(
      (v) => v.name === 's-just-above-half-n'
    )!;
    const twinSignature = fromHex(twin.signature);
    expect(big(twinSignature.subarray(48))).toBe(HALF_N + 1n);
    const key = fromHex(twin.publicKey!);
    expect(
      verify(
        'sha384',
        new Uint8Array([...fromHex(twin.domain), ...fromHex(twin.encoding)]),
        { key: ecdsaPublicKey(key), dsaEncoding: 'ieee-p1363' },
        twinSignature
      )
    ).toBe(true);
    expect(normalizeP384LowS(twinSignature).subarray(48)).toEqual(be48(HALF_N));
  });

  it('rejects every independent counterexample', async () => {
    const invalid = independent.invalidCases;
    const total = Object.values(invalid).reduce((sum, cases) => sum + cases.length, 0);
    expect(total).toBe(48);
    const standard = seedOf('standard-01');
    const anySignature = fromHex(independent.deviceSignatures[0]!.signature);
    for (const v of invalid.invalidP384PublicKeys) {
      expect(p384PublicKeyValid(fromHex(v.publicKey)), v.name).toBe(false);
      expect(
        await failureCode(
          verifyDeviceP384(fromHex(v.publicKey), text('d'), text('e'), anySignature)
        ),
        v.name
      ).toBe('invalid-key');
    }
    for (const v of invalid.invalidKeyBundles) {
      const controlPublicKey = fromHex(standard.controlPublicKey);
      controlPublicKey.set(fromHex(v.controlP384PublicKey), 1952);
      const bundle = deviceKeyBundle({
        controlPublicKey,
        signingPublicKey: fromHex(v.deviceP384PublicKey),
        encryptionPublicKey: fromHex(independent.deviceIds[0]!.encryptionPublicKey),
        transportPublicKey: new Uint8Array(32),
      });
      expect(Result.isFailure(bundle), v.name).toBe(true);
    }
    for (const v of invalid.invalidDeviceSignatures) {
      const pk = fromHex(
        v.keyName === undefined ? v.publicKey! : seedOf(v.keyName).deviceP384PublicKey
      );
      expect(
        await failureCode(
          verifyDeviceP384(pk, fromHex(v.domain), fromHex(v.encoding), fromHex(v.signature))
        ),
        v.name
      ).toBe('bad-signature');
    }
    for (const v of invalid.invalidCompositeSignatures) {
      const override = 'controlPublicKey' in v ? v.controlPublicKey : undefined;
      const pk = override ?? seedOf(v.keyName!).controlPublicKey;
      const code = await failureCode(
        verifyComposite(fromHex(pk), fromHex(v.ctx), fromHex(v.message), fromHex(v.signature))
      );
      expect(code, v.name).toBe(
        /control-(p384-)?pk/.test(v.name) ? 'invalid-key' : 'bad-signature'
      );
    }
    const k = await keys();
    expect(
      await failureCode(
        signComposite(
          { signatureSeed: SEED, controlP384Key: k.controlP384Key },
          new Uint8Array(256),
          text('m')
        )
      )
    ).toBe('invalid-operation');
  });
});
