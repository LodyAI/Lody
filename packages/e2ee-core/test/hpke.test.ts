import { deviceByTransportKey } from '@lody/e2ee-core/protocol';
import { envelopeFixture } from './keys/fixture';
import * as Envelopes from '@lody/e2ee-core/protocol';
import * as EpochKeys from '@lody/e2ee-core/protocol';
import * as KeyMaterial from '../src/internal/foundation/epoch-key';
import { concat } from '../src/internal/foundation/concat';
import type { DeviceKeySigner } from '../src/internal/crypto/device-signer';
import { verifyDeviceSignature } from '../src/internal/crypto/p384';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Deferred, Effect, Exit, Fiber, Result } from 'effect';
import * as Public from '../src/protocol';
import { copyEpochKeyBytes } from '../src/internal/foundation/epoch-key';
import { createEncryptionHandle } from '../src/internal/foundation/encryption-handle';
import { openXWingHpkeBase, sealXWingHpkeBase } from '../src/internal/crypto/xwing';
import { setXWingHpkeWasmEnabled } from '../src/internal/crypto/xwing-hpke-wasm';
import vector from './hpke-vector.json';

const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'));
const hex = (value: Uint8Array) => Buffer.from(value).toString('hex');
function ok<A, E>(result: Result.Result<A, E>): A {
  if (Result.isFailure(result)) throw result.failure;
  return result.success;
}
const v = vector.epoch;
const context: Public.EpochHpkeContext = {
  genesis: ok(Public.Bytes.genesisHash(bytes(v.genesis))),
  epoch: ok(Public.Bytes.epochNumber(v.epoch)),
  sender: ok(Public.Bytes.deviceId(bytes(v.sender))),
  recipient: ok(Public.Bytes.deviceId(bytes(v.recipient))),
};
const recipient = ok(Public.Bytes.encryptionPublicKey(bytes(v.pkR)));
const key = ok(Public.Bytes.epochKey(bytes(v.pt)));
const payload = () => ({ enc: bytes(v.enc), ct: bytes(v.ct) });
function handle(privateHex = v.skR) {
  return ok(createEncryptionHandle(bytes(privateHex)));
}
async function pair(privateHex = v.skR): Promise<CryptoKeyPair> {
  return handle(privateHex).encryption;
}
async function failure<A, E>(effect: Effect.Effect<A, E>) {
  const result = await Effect.runPromise(Effect.result(effect));
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isSuccess(result)) throw new Error('unexpected success');
  return result.failure;
}
function deterministicRandom() {
  const original = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
  vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation((target) => {
    if ((target as Uint8Array).length === 64) (target as Uint8Array).set(bytes(v.ikmE));
    else original(target);
    return target;
  });
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setXWingHpkeWasmEnabled(true);
});

describe('fixed Base X-Wing HPKE epoch primitive through the public entry', () => {
  it('classifies a closed or foreign encryption handle as native-unavailable rather than open-failed', async () => {
    const owned = handle();
    const opened = await Effect.runPromise(
      Public.openEpochKeyHpke(owned.encryption, recipient, context, payload())
    );
    expect(hex(copyEpochKeyBytes(opened))).toBe(v.pt);
    await owned.closeAsync();
    expect(
      await failure(Public.openEpochKeyHpke(owned.encryption, recipient, context, payload()))
    ).toMatchObject({ code: 'native-unavailable' });
    const foreign = (await globalThis.crypto.subtle.generateKey({ name: 'X25519' }, false, [
      'deriveBits',
    ])) as CryptoKeyPair;
    expect(
      await failure(Public.openEpochKeyHpke(foreign, recipient, context, payload()))
    ).toMatchObject({ code: 'native-unavailable' });
  });

  it('matches independent Python X-Wing HPKE Base KAT in WASM and fails closed without WASM', () => {
    const k = vector.xwing;
    setXWingHpkeWasmEnabled(true);
    expect(Public.xwingHpkeWasmActive()).toBe(true);
    const sealed = sealXWingHpkeBase(
      bytes(k.pkR),
      bytes(k.ikmE),
      bytes(k.info),
      bytes(k.aad),
      bytes(k.pt)
    );
    expect(sealed).not.toBeNull();
    expect(hex(sealed!.enc)).toBe(k.enc);
    expect(hex(sealed!.ct)).toBe(k.ct);
    const opened = openXWingHpkeBase(
      bytes(k.skR),
      sealed!.enc,
      bytes(k.info),
      bytes(k.aad),
      sealed!.ct
    );
    expect(opened).not.toBeNull();
    expect(hex(opened!)).toBe(k.pt);

    setXWingHpkeWasmEnabled(false);
    expect(Public.xwingHpkeWasmActive()).toBe(false);
    expect(
      sealXWingHpkeBase(bytes(k.pkR), bytes(k.ikmE), bytes(k.info), bytes(k.aad), bytes(k.pt))
    ).toBeUndefined();
    expect(
      openXWingHpkeBase(bytes(k.skR), sealed!.enc, bytes(k.info), bytes(k.aad), sealed!.ct)
    ).toBeUndefined();
  });

  it('matches independently encoded epoch AAD and Python X-Wing HPKE bytes in WASM, failing closed without WASM', async () => {
    expect(hex(ok(Public.epochHpkeAad(context)))).toBe(v.aad);
    setXWingHpkeWasmEnabled(true);
    deterministicRandom();
    const sealed = await Effect.runPromise(Public.sealEpochKeyHpke(recipient, key, context));
    expect(sealed).toEqual(payload());
    const keyPair = await pair();
    const opened = await Effect.runPromise(
      Public.openEpochKeyHpke(keyPair, recipient, context, sealed)
    );
    expect(hex(copyEpochKeyBytes(opened))).toBe(v.pt);
    expect(Object.keys(opened)).toEqual([]);
    vi.restoreAllMocks();

    setXWingHpkeWasmEnabled(false);
    expect(await failure(Public.sealEpochKeyHpke(recipient, key, context))).toMatchObject({
      code: 'native-unavailable',
    });
    expect(
      await failure(Public.openEpochKeyHpke(keyPair, recipient, context, sealed))
    ).toMatchObject({
      code: 'native-unavailable',
    });
    const handleWithoutWasm = createEncryptionHandle(bytes(v.skR));
    expect(Result.isFailure(handleWithoutWasm)).toBe(true);
    if (Result.isFailure(handleWithoutWasm)) {
      expect(handleWithoutWasm.failure.code).toBe('wasm-unavailable');
    }
  });

  it('runs with host secure randomness, fresh 1120-byte seals and non-extractable handles', async () => {
    const seed = new Uint8Array(32);
    globalThis.crypto.getRandomValues(seed);
    const owned = ok(createEncryptionHandle(seed));
    seed.fill(0);
    expect(owned.encryption.privateKey.extractable).toBe(false);
    const first = await Effect.runPromise(Public.sealEpochKeyHpke(owned.enc, key, context));
    const second = await Effect.runPromise(Public.sealEpochKeyHpke(owned.enc, key, context));
    expect(first.enc).not.toEqual(second.enc);
    for (const sealed of [first, second]) {
      expect(sealed.enc.length).toBe(1120);
      expect(sealed.ct.length).toBe(48);
      const opened = await Effect.runPromise(
        Public.openEpochKeyHpke(owned.encryption, owned.enc, context, sealed)
      );
      expect(hex(copyEpochKeyBytes(opened))).toBe(v.pt);
    }
    await owned.closeAsync();
  });

  it.each(['genesis', 'epoch', 'sender', 'recipient'] as const)(
    'rejects a different trusted %s',
    async (field) => {
      const changed = { ...context };
      if (field === 'genesis')
        changed.genesis = ok(Public.Bytes.genesisHash(new Uint8Array(32).fill(9)));
      if (field === 'epoch') changed.epoch = ok(Public.Bytes.epochNumber(257));
      if (field === 'sender') changed.sender = context.recipient;
      if (field === 'recipient') changed.recipient = context.sender;
      expect(
        await failure(Public.openEpochKeyHpke(await pair(), recipient, changed, payload()))
      ).toMatchObject({ code: 'open-failed' });
    }
  );

  it.each([-1, 1.5, 0x1_0000_0000, NaN])(
    'rejects invalid epoch %s before crypto',
    async (epoch) => {
      const invalid = { ...context, epoch } as Public.EpochHpkeContext;
      expect(Result.isFailure(Public.epochHpkeAad(invalid))).toBe(true);
      await failure(Public.sealEpochKeyHpke(recipient, key, invalid));
    }
  );

  it('revalidates malformed context and forged key wrappers', async () => {
    for (const field of ['genesis', 'sender', 'recipient'] as const) {
      const invalid = {
        ...context,
        [field]: { toBytes: () => new Uint8Array(31) },
      } as unknown as Public.EpochHpkeContext;
      expect(Result.isFailure(Public.epochHpkeAad(invalid))).toBe(true);
      await failure(Public.sealEpochKeyHpke(recipient, key, invalid));
    }
    await failure(
      Public.sealEpochKeyHpke(
        { toBytes: () => new Uint8Array(32) } as unknown as Public.Bytes.EncryptionPublicKey,
        key,
        context
      )
    );
    expect(
      await failure(Public.sealEpochKeyHpke(recipient, {} as Public.Bytes.EpochKey, context))
    ).toMatchObject({ code: 'invalid-input' });
  });

  it.each([0, 32, 1119, 1121, 1024 * 1024])(
    'rejects encapsulated-key length %s before copying',
    async (length) => {
      await failure(
        Public.openEpochKeyHpke(await pair(), recipient, context, {
          ...payload(),
          enc: new Uint8Array(length),
        })
      );
    }
  );
  it.each([0, 47, 49, 1024 * 1024])(
    'rejects ciphertext length %s before copying',
    async (length) => {
      await failure(
        Public.openEpochKeyHpke(await pair(), recipient, context, {
          ...payload(),
          ct: new Uint8Array(length),
        })
      );
    }
  );

  it('rejects tampering, low-order X25519 encapsulation, malformed ML-KEM modulus and mismatched local recipient', async () => {
    const keys = await pair();
    for (const field of ['enc', 'ct'] as const) {
      const changed = payload();
      changed[field][0] ^= 1;
      expect(
        await failure(Public.openEpochKeyHpke(keys, recipient, context, changed))
      ).toMatchObject({ code: 'open-failed' });
    }
    const lowEnc = bytes(v.enc);
    lowEnc.fill(0, 1088, 1120);
    expect(
      await failure(
        Public.openEpochKeyHpke(keys, recipient, context, { ...payload(), enc: lowEnc })
      )
    ).toMatchObject({ code: 'open-failed' });
    const other = ok(createEncryptionHandle(new Uint8Array(32).fill(0x99)));
    expect(
      await failure(Public.openEpochKeyHpke(other.encryption, recipient, context, payload()))
    ).toMatchObject({ code: 'recipient-mismatch' });
    await other.closeAsync();
    const badModulus = bytes(v.pkR);
    badModulus[0] = 0x01;
    badModulus[1] = 0x0d;
    expect(Result.isFailure(Public.Bytes.encryptionPublicKey(badModulus))).toBe(true);
    const badTail = bytes(v.pkR);
    badTail.fill(0, 1184, 1216);
    badTail[1184] = 1;
    expect(Result.isFailure(Public.Bytes.encryptionPublicKey(badTail))).toBe(true);
  });

  it('rejects old v1 info and arbitrary plaintext lengths without changing the public suite', async () => {
    const keys = await pair();
    const aad = bytes(v.aad);
    const oldInfo = sealXWingHpkeBase(
      bytes(v.pkR),
      bytes(v.ikmE),
      new TextEncoder().encode('lody-e2ee/hpke-epoch/v1\0'),
      aad,
      bytes(v.pt)
    );
    expect(oldInfo).not.toBeNull();
    await failure(
      Public.openEpochKeyHpke(keys, recipient, context, {
        enc: oldInfo!.enc,
        ct: oldInfo!.ct,
      })
    );
    expect(
      sealXWingHpkeBase(bytes(v.pkR), bytes(v.ikmE), bytes(v.info), aad, new Uint8Array(31))
    ).toBeNull();
    await failure(
      Public.openEpochKeyHpke(keys, recipient, context, {
        enc: oldInfo!.enc,
        ct: oldInfo!.ct.subarray(0, 47),
      })
    );
  });

  it('wipes owned random and plaintext buffers after random failure while preserving caller key', async () => {
    let random: Uint8Array | undefined;
    const wiped: Uint8Array[] = [];
    const fill = Uint8Array.prototype.fill;
    vi.spyOn(Uint8Array.prototype, 'fill').mockImplementation(function (
      this: Uint8Array,
      value,
      ...rest
    ) {
      if (hex(this) === v.pt) wiped.push(this);
      return fill.call(this, value, ...rest);
    });
    vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation((target) => {
      random = target as Uint8Array;
      random.fill(7);
      throw new Error(v.pt);
    });
    const result = await failure(Public.sealEpochKeyHpke(recipient, key, context));
    expect(result).toMatchObject({ code: 'random-unavailable' });
    expect(JSON.stringify(result)).not.toContain(v.pt);
    expect(random).toEqual(new Uint8Array(64));
    expect(wiped.length).toBeGreaterThan(0);
    for (const value of wiped) expect(value).toEqual(new Uint8Array(32));
    expect(hex(copyEpochKeyBytes(key))).toBe(v.pt);
  });

  it('rejects an absent host random source without library fallback', async () => {
    vi.stubGlobal('crypto', undefined);
    expect(await failure(Public.sealEpochKeyHpke(recipient, key, context))).toMatchObject({
      code: 'random-unavailable',
    });
  });

  it('captures payload bytes before opening so caller mutation does not corrupt verification', async () => {
    const keys = await pair(),
      input = payload();
    const opened = await Effect.runPromise(
      Public.openEpochKeyHpke(keys, recipient, context, input)
    );
    input.enc.fill(0);
    input.ct.fill(0);
    expect(hex(copyEpochKeyBytes(opened))).toBe(v.pt);
  });
});

describe('authorized signed epoch envelopes through the public subentry', () => {
  it.each([0, 1, 2] as const)(
    'opens the committed key for active recipient kind %s with real X-Wing HPKE and signature',
    async (kind) => {
      const f = envelopeFixture(kind),
        frame = await Effect.runPromise(f.prepare());
      const sealedParts = ok(Envelopes.authenticateEpochEnvelope(f.view(), f.context, frame));
      expect(sealedParts.enc.length).toBe(1120);
      expect(sealedParts.ct.length).toBe(48);
      sealedParts.ct.fill(0);
      const opened = await Effect.runPromise(
        Envelopes.openEpochEnvelope({
          context: f.context,
          pair: await pair(),
          frame,
          ledger: f.ledger,
        })
      );
      expect(hex(copyEpochKeyBytes(opened))).toBe(v.pt);
      expect(ok(EpochKeys.commitEpochKey(f.context.genesis, 0, opened))).toEqual(
        ok(EpochKeys.commitEpochKey(f.context.genesis, 0, f.secret))
      );
    }
  );
  it('rejects forged view, trusted routing substitution, bad signature and signer output', async () => {
    const f = envelopeFixture(),
      view = f.view(),
      frame = await Effect.runPromise(f.prepare());
    expect(
      Result.isFailure(Envelopes.authenticateEpochEnvelope({ ...view }, f.context, frame))
    ).toBe(true);
    for (const checkedContext of [
      { ...f.context, genesis: ok(Public.Bytes.genesisHash(new Uint8Array(32).fill(99))) },
      { ...f.context, epoch: ok(Public.Bytes.epochNumber(1)) },
      { ...f.context, recipient: f.owner.deviceId },
      { ...f.context, sender: f.phone.deviceId },
    ])
      expect(
        Result.isFailure(Envelopes.authenticateEpochEnvelope(view, checkedContext, frame))
      ).toBe(true);
    const bad = new Uint8Array(frame);
    bad[bad.length - 1] ^= 1;
    expect(Result.isFailure(Envelopes.authenticateEpochEnvelope(view, f.context, bad))).toBe(true);
    expect(
      await failure(
        Envelopes.prepareEpochEnvelope({
          context: f.context,
          key: f.secret,
          ledger: f.ledger,
          signer: {
            deviceId: f.owner.ledgerSigner.deviceId,
            keyBundle: f.owner.ledgerSigner.keyBundle,
            signControl: f.owner.ledgerSigner.signControl,
            signDevice: () => Effect.succeed(new Uint8Array(96)),
          },
        })
      )
    ).toMatchObject({ code: 'bad-signature' });
    expect(
      await failure(
        Envelopes.prepareEpochEnvelope({
          context: f.context,
          key: ok(Public.Bytes.epochKey(new Uint8Array(32).fill(99))),
          ledger: f.ledger,
          signer: f.owner.ledgerSigner,
        })
      )
    ).toMatchObject({ code: 'commitment-mismatch' });
  });
  it('does not confuse valid outer signature with AEAD or plaintext commitment', async () => {
    const f = envelopeFixture(),
      frame = await Effect.runPromise(f.prepare());
    const bad = new Uint8Array(frame);
    bad[bad.length - 97] ^= 1;
    const resigned = f.resign(bad);
    expect(
      Result.isSuccess(Envelopes.authenticateEpochEnvelope(f.view(), f.context, resigned))
    ).toBe(true);
    expect(
      await failure(
        Envelopes.openEpochEnvelope({
          context: f.context,
          pair: await pair(),
          frame: resigned,
          ledger: f.ledger,
        })
      )
    ).toMatchObject({ code: 'open-failed' });
    const wrong = await Effect.runPromise(
      Public.sealEpochKeyHpke(
        recipient,
        ok(Public.Bytes.epochKey(new Uint8Array(32).fill(99))),
        f.context
      )
    );
    const unsigned = concat([
      ok(Public.epochHpkeAad(f.context)),
      wrong.enc,
      wrong.ct,
      new Uint8Array(96),
    ]);
    const signed = f.resign(unsigned);
    let owned: Public.Bytes.EpochKey | undefined;
    const factory = KeyMaterial.epochKey;
    vi.spyOn(KeyMaterial, 'epochKey').mockImplementation((input) => {
      const parsed = factory(input);
      if (Result.isSuccess(parsed)) owned = parsed.success;
      return parsed;
    });
    expect(
      await failure(
        Envelopes.openEpochEnvelope({
          context: f.context,
          pair: await pair(),
          frame: signed,
          ledger: f.ledger,
        })
      )
    ).toMatchObject({ code: 'commitment-mismatch' });
    expect(owned).toBeDefined();
    expect(() => copyEpochKeyBytes(owned!)).toThrow('invalid-epoch-key');
  });
  it('captures frame before asynchronous ledger lookup and rejects recipient revocation while signing', async () => {
    const f = envelopeFixture(),
      frame = await Effect.runPromise(f.prepare());
    const before = f.view();
    let first = true;
    const opened = await Effect.runPromise(
      Envelopes.openEpochEnvelope({
        context: f.context,
        pair: await pair(),
        frame,
        ledger: () =>
          Effect.sync(() => {
            if (first) {
              first = false;
              frame.fill(0);
            }
            return before;
          }),
      })
    );
    expect(hex(copyEpochKeyBytes(opened))).toBe(v.pt);
    const signer: DeviceKeySigner = {
      deviceId: f.owner.ledgerSigner.deviceId,
      keyBundle: f.owner.ledgerSigner.keyBundle,
      signControl: f.owner.ledgerSigner.signControl,
      signDevice: (domain, encoding) =>
        Effect.sync(() => {
          f.append([5, f.phone.deviceId.toBytes()]);
          return new Uint8Array(f.owner.device(domain, encoding));
        }),
    };
    expect(
      await failure(
        Envelopes.prepareEpochEnvelope({
          context: f.context,
          key: f.secret,
          ledger: f.ledger,
          signer,
        })
      )
    ).toMatchObject({ code: 'unauthorized' });
    expect(!!deviceByTransportKey(f.view().inspectState(), f.phone.raw)).toBe(false);
  });
  it('public envelope and staged-group checks verify every signature before succeeding', async () => {
    const f = envelopeFixture(),
      frame = await Effect.runPromise(f.prepare()),
      senderKey = f.owner.ledgerSigner.keyBundle.signingPublicKey,
      forged = new Uint8Array(frame);
    forged[forged.length - 1] ^= 1;
    const loose = (fn: unknown, ...args: unknown[]) =>
      (fn as (...input: unknown[]) => Result.Result<unknown, unknown>)(...args, []);
    expect(
      Result.isFailure(
        loose(Envelopes.authenticateEpochEnvelopeSignature, f.context, senderKey, forged)
      )
    ).toBe(true);
    expect(
      Result.isFailure(loose(Envelopes.authenticateEpochEnvelope, f.view(), f.context, forged))
    ).toBe(true);
  });
  it('caches and returns only the exact frame whose signature it verified', async () => {
    const f = envelopeFixture();
    const signer: DeviceKeySigner = {
      deviceId: f.owner.ledgerSigner.deviceId,
      keyBundle: f.owner.ledgerSigner.keyBundle,
      signControl: f.owner.ledgerSigner.signControl,
      signDevice: (domain, encoding) =>
        Effect.sync(() => {
          const signature = new Uint8Array(f.owner.device(domain, encoding));
          queueMicrotask(() => {
            signature[95] ^= 1;
          });
          return signature;
        }),
    };
    const result = await Effect.runPromise(
      Effect.result(
        Envelopes.prepareEpochEnvelope({
          context: f.context,
          key: f.secret,
          signer,
          ledger: f.ledger,
        })
      )
    );
    if (Result.isFailure(result)) return;
    const frame = result.success;
    const fresh = verifyDeviceSignature(
      f.owner.ledgerSigner.keyBundle.signingPublicKey,
      new TextEncoder().encode('lody-e2ee/epoch-env/v3\0'),
      frame.subarray(0, -96),
      frame.subarray(-96)
    );
    expect(Result.isSuccess(fresh)).toBe(true);
    expect(Result.isSuccess(Envelopes.authenticateEpochEnvelope(f.view(), f.context, frame))).toBe(
      true
    );
  });
  it('permits machine key forwarding but rejects Recovery as a sender', async () => {
    for (const kind of [1, 2] as const) {
      const f = envelopeFixture(kind);
      const forwardingContext = {
        ...f.context,
        sender: f.phone.deviceId,
        recipient: f.owner.deviceId,
      };
      const result = await Effect.runPromise(
        Effect.result(
          Envelopes.prepareEpochEnvelope({
            context: forwardingContext,
            key: f.secret,
            signer: f.phone.ledgerSigner,
            ledger: f.ledger,
          })
        )
      );
      if (kind === 2) expect(Result.isFailure(result)).toBe(true);
      else expect(Result.isSuccess(result)).toBe(true);
    }
  });
  it('rejects revocation after real decryption and invalidates its operation-owned key', async () => {
    const f = envelopeFixture(),
      frame = await Effect.runPromise(f.prepare()),
      keys = await pair();
    let owned: Public.Bytes.EpochKey | undefined;
    const factory = KeyMaterial.epochKey;
    vi.spyOn(KeyMaterial, 'epochKey').mockImplementation((input) => {
      const parsed = factory(input);
      if (Result.isSuccess(parsed)) owned = parsed.success;
      return parsed;
    });
    let first = true;
    const ledger = () =>
      Effect.sync(() => {
        if (first) first = false;
        else f.append([5, f.phone.deviceId.toBytes()]);
        return f.view();
      });
    expect(
      await failure(Envelopes.openEpochEnvelope({ context: f.context, pair: keys, frame, ledger }))
    ).toMatchObject({ code: 'unauthorized' });
    expect(owned).toBeDefined();
    expect(() => copyEpochKeyBytes(owned!)).toThrow('invalid-epoch-key');
  });
  it('cleans an opened operation key when cancellation interrupts the post-crypto authority wait', async () => {
    const f = envelopeFixture(),
      frame = await Effect.runPromise(f.prepare()),
      keys = await pair();
    let owned: Public.Bytes.EpochKey | undefined;
    const factory = KeyMaterial.epochKey;
    vi.spyOn(KeyMaterial, 'epochKey').mockImplementation((input) => {
      const parsed = factory(input);
      if (Result.isSuccess(parsed)) owned = parsed.success;
      return parsed;
    });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const reached = yield* Deferred.make<void>();
          let first = true;
          const ledger = () =>
            Effect.gen(function* () {
              if (first) {
                first = false;
                return f.view();
              }
              yield* Deferred.succeed(reached, undefined);
              return yield* Effect.never;
            });
          const worker = yield* Effect.forkChild(
            Envelopes.openEpochEnvelope({ context: f.context, pair: keys, frame, ledger })
          );
          yield* Deferred.await(reached);
          expect(hex(copyEpochKeyBytes(owned!))).toBe(v.pt);
          yield* Fiber.interrupt(worker);
          const exit = yield* Fiber.await(worker);
          expect(Exit.isFailure(exit)).toBe(true);
          expect(() => copyEpochKeyBytes(owned!)).toThrow('invalid-epoch-key');
        })
      )
    );
  });
});
