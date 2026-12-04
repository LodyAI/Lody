import { afterEach, describe, expect, it, vi } from 'vitest';
import { Effect, Exit, Fiber, Result } from 'effect';
import { importBrowserDevice } from '@lody/e2ee-core/adapters/browser-crypto';
import * as Public from '@lody/e2ee-core/protocol';
import { copyEpochKeyBytes } from '../src/internal/foundation/epoch-key';
import { setEd25519WasmEnabled } from '../src/internal/foundation/ed25519-wasm';
import {
  deriveXWingPublicKey,
  openXWingHpkeBase,
  sealXWingHpkeBase,
} from '../src/internal/crypto/xwing';
import { setXWingHpkeWasmEnabled } from '../src/internal/crypto/xwing-hpke-wasm';
import vector from './hpke-vector.json';

const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'));
const hex = (value: Uint8Array) => Buffer.from(value).toString('hex');
const ok = <A, E>(value: Result.Result<A, E>) => Result.getOrThrow(value);
const seed = () => bytes('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60');
const signingPublic = 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a';
const signature =
  'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b';
const v = vector.epoch;
const context: Public.EpochHpkeContext = {
  genesis: ok(Public.Bytes.genesisHash(bytes(v.genesis))),
  epoch: ok(Public.Bytes.epochNumber(v.epoch)),
  sender: ok(Public.Bytes.signingPublicKey(bytes(v.sender))),
  recipient: ok(Public.Bytes.signingPublicKey(bytes(v.recipient))),
};
const epochKey = ok(Public.Bytes.epochKey(bytes(v.pt)));
const payload = () => ({ enc: bytes(v.enc), ct: bytes(v.ct) });
const device = () =>
  importBrowserDevice({ signingPrivate: seed(), encryptionPrivate: bytes(v.skR) });
const result = <A, E, R = never>(work: Effect.Effect<A, E, R>) => Effect.result(work);
const rejectNativeCurves = () => {
  const subtle = globalThis.crypto.subtle;
  const importKey = subtle.importKey.bind(subtle);
  const nativeSign = subtle.sign.bind(subtle);
  vi.spyOn(subtle, 'importKey').mockImplementation((...args) => {
    const name = typeof args[2] === 'string' ? args[2] : args[2].name;
    if (name === 'Ed25519' || name === 'X25519')
      return Promise.reject(new DOMException('curve unsupported', 'NotSupportedError'));
    return importKey(...args);
  });
  vi.spyOn(subtle, 'sign').mockImplementation((algorithm, key, data) => {
    if ((typeof algorithm === 'string' ? algorithm : algorithm.name) === 'Ed25519')
      return Promise.reject(new DOMException('curve unsupported', 'NotSupportedError'));
    return nativeSign(algorithm, key, data);
  });
};
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setEd25519WasmEnabled(true);
  setXWingHpkeWasmEnabled(true);
});

describe('opt-in browser curve capabilities', () => {
  it('hands the transport opener a wiped copy of its seed and refuses after close', async () => {
    const { getPublicKey } = await import('@noble/ed25519');
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const d = yield* device();
          let handed: Uint8Array | undefined;
          const endpointId = yield* d.withTransportSeed(async (seed) => {
            handed = seed;
            return Buffer.from(getPublicKey(seed)).toString('hex');
          });
          // The opener derives the device's own ledger signing key (the iroh EndpointId).
          expect(endpointId).toBe(Buffer.from(d.publicKey.toBytes()).toString('hex'));
          expect(handed?.every((byte) => byte === 0)).toBe(true);
          // The device keeps its own secret and still signs.
          yield* d.sign(new Uint8Array([1]));
          yield* d.close;
          const refused = yield* Effect.exit(d.withTransportSeed(async () => 'opened'));
          expect(Exit.isFailure(refused)).toBe(true);
        })
      )
    );
  });

  it('an interrupted handoff still waits for the opener before wiping and closing', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const d = yield* device();
          let handed: Uint8Array | undefined;
          let release!: (value: string) => void;
          const opening = new Promise<string>((resolve) => (release = resolve));
          let entered!: () => void;
          const started = new Promise<void>((resolve) => (entered = resolve));
          const fiber = yield* Effect.forkChild(
            d.withTransportSeed((seed) => {
              handed = seed;
              entered();
              return opening;
            })
          );
          yield* Effect.promise(() => started);
          const interrupted = yield* Effect.forkChild(Fiber.interrupt(fiber));
          const closing = yield* Effect.forkChild(d.close);
          yield* Effect.yieldNow;
          // Native open is still in flight: the copy is intact and close has not drained.
          expect(handed?.some((byte) => byte !== 0)).toBe(true);
          expect(closing.pollUnsafe()).toBeUndefined();
          release('endpoint');
          const exit = yield* Fiber.await(fiber);
          yield* Fiber.join(interrupted);
          yield* Fiber.join(closing);
          // Interruption lands only after actual settlement; then the copy is wiped.
          expect(Exit.hasInterrupts(exit)).toBe(true);
          expect(handed?.every((byte) => byte === 0)).toBe(true);
        })
      )
    );
  });

  it('owns independent imported private bytes, matches RFC Ed25519 and X-Wing and exposes no raw private handle', async () => {
    const signing = seed(),
      encryption = bytes(v.skR);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const d = yield* importBrowserDevice({
            signingPrivate: signing,
            encryptionPrivate: encryption,
          });
          signing.fill(0);
          encryption.fill(0);
          expect(hex(d.publicKey.toBytes())).toBe(signingPublic);
          expect(hex(d.enc.toBytes())).toBe(v.pkR);
          expect(hex((yield* Public.signVerified(d, new Uint8Array())).toBytes())).toBe(signature);
          expect(d.encryption.privateKey.extractable).toBe(false);
          expect(Object.keys(d.encryption.privateKey).sort()).toEqual([
            'algorithm',
            'extractable',
            'type',
            'usages',
          ]);
          yield* Effect.promise(() =>
            expect(
              globalThis.crypto.subtle.exportKey('pkcs8', d.encryption.privateKey)
            ).rejects.toThrow()
          );
          const opened = yield* Public.openEpochKeyHpke(d.encryption, d.enc, context, payload());
          expect(hex(copyEpochKeyBytes(opened))).toBe(v.pt);
        })
      )
    );
  });

  it('signs, strictly verifies, seals and opens while WASM and native Ed25519/X25519 are unavailable', async () => {
    setEd25519WasmEnabled(false);
    setXWingHpkeWasmEnabled(false);
    rejectNativeCurves();
    const random = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
    vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation((target) => {
      if ((target as Uint8Array).length === 64) (target as Uint8Array).set(bytes(v.ikmE));
      else random(target);
      return target;
    });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const d = yield* device();
          const signed = yield* Public.signVerified(d, Uint8Array.of(71, 12, 21));
          expect(
            Result.isSuccess(
              Public.verifySignature(
                d.publicKey.toBytes(),
                Uint8Array.of(71, 12, 21),
                signed.toBytes()
              )
            )
          ).toBe(true);
          expect(
            Result.isFailure(
              Public.verifySignature(
                d.publicKey.toBytes(),
                Uint8Array.of(71, 12, 22),
                signed.toBytes()
              )
            )
          ).toBe(true);
          expect(yield* Public.sealEpochKeyHpke(d.enc, epochKey, context)).toEqual(payload());
          expect(
            hex(
              copyEpochKeyBytes(
                yield* Public.openEpochKeyHpke(d.encryption, d.enc, context, payload())
              )
            )
          ).toBe(v.pt);
        })
      )
    );
  });

  it('interoperates both ways between WASM and pure-JS X-Wing backends at fixed bytes', async () => {
    setXWingHpkeWasmEnabled(false);
    const jsSealed = sealXWingHpkeBase(
      bytes(v.pkR),
      bytes(v.ikmE),
      bytes(v.info),
      bytes(v.aad),
      bytes(v.pt)
    )!;
    setXWingHpkeWasmEnabled(true);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const d = yield* device();
          expect(
            hex(
              copyEpochKeyBytes(
                yield* Public.openEpochKeyHpke(d.encryption, d.enc, context, {
                  enc: jsSealed.enc,
                  ct: jsSealed.ct,
                })
              )
            )
          ).toBe(v.pt);
          const originalRandom = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
          vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation((target) => {
            if ((target as Uint8Array).length === 64) (target as Uint8Array).set(bytes(v.ikmE));
            else originalRandom(target);
            return target;
          });
          const sealed = yield* Public.sealEpochKeyHpke(d.enc, epochKey, context);
          expect(sealed).toEqual(payload());
          setXWingHpkeWasmEnabled(false);
          const opened = openXWingHpkeBase(
            bytes(v.skR),
            sealed.enc,
            bytes(v.info),
            bytes(v.aad),
            sealed.ct
          );
          expect(hex(opened!)).toBe(v.pt);
        })
      )
    );
  });

  it('rejects substituted AAD, recipients, low-order encapsulation and modified ciphertext', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const d = yield* device();
          for (const changed of [
            { ...context, epoch: ok(Public.Bytes.epochNumber(v.epoch + 1)) },
            { ...context, genesis: ok(Public.Bytes.genesisHash(new Uint8Array(32).fill(73))) },
            { ...context, sender: context.recipient },
            { ...context, recipient: context.sender },
          ])
            expect(
              Result.isFailure(
                yield* result(Public.openEpochKeyHpke(d.encryption, d.enc, changed, payload()))
              )
            ).toBe(true);
          const lowZero = bytes(v.enc);
          lowZero.fill(0, 1088, 1120);
          const lowOne = bytes(v.enc);
          lowOne.fill(0, 1088, 1120);
          lowOne[1088] = 1;
          for (const enc of [lowZero, lowOne])
            expect(
              Result.isFailure(
                yield* result(
                  Public.openEpochKeyHpke(d.encryption, d.enc, context, { ...payload(), enc })
                )
              )
            ).toBe(true);
          const ct = bytes(v.ct);
          ct[0] ^= 1;
          expect(
            Result.isFailure(
              yield* result(
                Public.openEpochKeyHpke(d.encryption, d.enc, context, { ...payload(), ct })
              )
            )
          ).toBe(true);
          const otherPk = deriveXWingPublicKey(new Uint8Array(32).fill(7))!;
          expect(
            Result.isFailure(
              yield* result(
                Public.openEpochKeyHpke(
                  d.encryption,
                  ok(Public.Bytes.encryptionPublicKey(otherPk)),
                  context,
                  payload()
                )
              )
            )
          ).toBe(true);
          const other = yield* device();
          expect(
            Result.isFailure(
              yield* result(
                Public.openEpochKeyHpke(
                  { privateKey: d.encryption.privateKey, publicKey: other.encryption.publicKey },
                  d.enc,
                  context,
                  payload()
                )
              )
            )
          ).toBe(true);
          expect(
            Result.isFailure(
              yield* result(
                Public.openEpochKeyHpke(structuredClone(d.encryption), d.enc, context, payload())
              )
            )
          ).toBe(true);
        })
      )
    );
  });

  it('closes admission synchronously and refuses subsequent sign and open calls', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const d = yield* device();
          yield* d.close;
          expect(Result.isFailure(yield* result(d.sign(new Uint8Array())))).toBe(true);
          expect(
            Result.isFailure(
              yield* result(Public.openEpochKeyHpke(d.encryption, d.enc, context, payload()))
            )
          ).toBe(true);
          yield* d.close;
        })
      )
    );
  });

  it('does not resume handles after Scope release and rejects invalid private input', async () => {
    const d = await Effect.runPromise(Effect.scoped(device()));
    expect(Result.isFailure(await Effect.runPromise(result(d.sign(new Uint8Array()))))).toBe(true);
    expect(
      Result.isFailure(
        await Effect.runPromise(
          result(Public.openEpochKeyHpke(d.encryption, d.enc, context, payload()))
        )
      )
    ).toBe(true);
    for (const length of [0, 31, 33])
      expect(
        Result.isFailure(
          await Effect.runPromise(
            Effect.scoped(
              result(
                importBrowserDevice({
                  signingPrivate: new Uint8Array(length),
                  encryptionPrivate: bytes(v.skR),
                })
              )
            )
          )
        )
      ).toBe(true);
  });
});
