import { afterEach, describe, expect, it, vi } from 'vitest';
import { Cause, Deferred, Effect, Exit, Fiber, Result } from 'effect';
import * as P from '@lody/e2ee-core/protocol';
import { makeRealtimeContentBinding } from '@lody/e2ee-core/adapters/loro-streams';
import * as Crypto from '../src/internal/crypto/content';
import { contentSignatureInput } from '../src/internal/foundation/content-format';
import { copyEpochKeyBytes, disposeEpochKey } from '../src/internal/foundation/epoch-key';
import { envelopeFixture } from './keys/fixture';
import { testDevice, type TestDevice } from './ledger-devices';

const read = <A, E>(value: Result.Result<A, E>): A => Result.getOrThrow(value);
const bytes = (value: string) => new Uint8Array(Buffer.from(value, 'hex'));
const hex = (value: Uint8Array) => Buffer.from(value).toString('hex');
const vector = {
  genesis: '11'.repeat(32),
  epoch: 16909060,
  resource: 'realtime-target-a',
  epochKey: '07'.repeat(32),
  plaintext: hex(new TextEncoder().encode('synthetic realtime content v1')),
};
const scope: P.DocumentScope = {
  genesis: vector.genesis,
  epoch: vector.epoch,
  resource: vector.resource,
};
const pairs = [
  ['presence', P.sealPresenceContent, P.openPresenceContent],
  ['rpc-request', P.sealRpcRequestContent, P.openRpcRequestContent],
  ['rpc-response', P.sealRpcResponseContent, P.openRpcResponseContent],
] as const;
const owner = testDevice(31),
  attacker = testDevice(42);
const ownerId = hex(owner.deviceId.toBytes());
const expectedOf = (device: TestDevice) => ({
  deviceId: hex(device.deviceId.toBytes()),
  signingPublicKey: device.bundle.signingPublicKey,
});
function fixture() {
  return {
    scope: { ...scope },
    epochKey: read(P.Bytes.epochKey(bytes(vector.epochKey))),
    signer: owner.ledgerSigner,
    plaintext: bytes(vector.plaintext),
    additionalData: new Uint8Array([1, 2, 3]),
  };
}
const openInput = (input: ReturnType<typeof fixture>, frame: Uint8Array) => ({
  scope: input.scope,
  epochKey: input.epochKey,
  expectedSigner: expectedOf(owner),
  frame,
  additionalData: input.additionalData,
});
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.result(effect));
/** Re-sign `unsigned` with the owner's real device key for another context. */
function resign(
  context: P.DocumentScope,
  purpose: P.ContentPurpose,
  frame: Uint8Array,
  additionalData: Uint8Array
) {
  const unsigned = frame.subarray(0, -96);
  const input = read(contentSignatureInput({ ...context, purpose }, unsigned, additionalData));
  return new Uint8Array([...unsigned, ...owner.device(input.domain, input.encoding)]);
}
function code(value: Result.Result<unknown, { readonly code: string }>) {
  expect(Result.isFailure(value)).toBe(true);
  return Result.isFailure(value) ? value.failure.code : undefined;
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('purpose-specific opaque realtime content', () => {
  it.each(pairs)(
    'isolates %s from purpose, genesis, epoch, resource, binding and other valid signers',
    async (_, seal, open) => {
      const input = fixture();
      const frame = await Effect.runPromise(seal(input));
      const original = openInput(input, frame);
      for (const [, , otherOpen] of pairs) {
        if (otherOpen !== open) expect(Result.isFailure(await run(otherOpen(original)))).toBe(true);
      }
      for (const replacement of [
        { genesis: '22'.repeat(32) },
        { epoch: scope.epoch + 1 },
        { resource: 'realtime-target-b' },
      ]) {
        expect(
          Result.isFailure(await run(open({ ...original, scope: { ...scope, ...replacement } })))
        ).toBe(true);
      }
      expect(
        Result.isFailure(
          await run(open({ ...original, additionalData: new Uint8Array([1, 2, 4]) }))
        )
      ).toBe(true);
      const attackerFrame = await Effect.runPromise(
        seal({ ...input, signer: attacker.ledgerSigner })
      );
      expect(code(await run(open({ ...original, frame: attackerFrame })))).toBe(
        'content-signer-mismatch'
      );
      expect(code(await run(open({ ...original, expectedSigner: expectedOf(attacker) })))).toBe(
        'content-signer-mismatch'
      );
      expect(
        code(
          await run(
            open({
              ...original,
              expectedSigner: {
                deviceId: ownerId,
                signingPublicKey: attacker.bundle.signingPublicKey,
              },
            })
          )
        )
      ).toBe('bad-content-signature');
      const damaged = frame.slice();
      damaged[damaged.length - 1]! ^= 1;
      // Signature validation precedes even trying the invalid epoch-key capability.
      disposeEpochKey(input.epochKey);
      expect(code(await run(open({ ...original, frame: damaged })))).toBe('bad-content-signature');
    }
  );

  it.each(pairs)(
    'rejects valid re-signing of %s ciphertext under another context at AEAD',
    async (purpose, seal, open) => {
      const input = fixture();
      const frame = await Effect.runPromise(seal(input));
      const changedScope = { ...scope, resource: 'realtime-target-b' };
      const rebound = resign(changedScope, purpose, frame, input.additionalData);
      expect(code(await run(open({ ...openInput(input, rebound), scope: changedScope })))).toBe(
        'content-authentication-failed'
      );
    }
  );

  it('leaves document purposes restricted', async () => {
    const f = envelopeFixture();
    for (const [purpose] of pairs) {
      const wrongScope = {
        genesis: hex(f.view().genesis.toBytes()),
        epoch: 0,
        resource: 'doc',
        purpose,
      };
      const invalidKey = {} as P.DocumentKey;
      const result = await Effect.runPromise(
        Effect.result(
          P.sealDocument({
            scope: wrongScope,
            documentKey: invalidKey,
            signer: f.owner.ledgerSigner,
            plaintext: new Uint8Array([1]),
            ledger: () => Effect.succeed(f.view()),
          })
        )
      );
      expect(code(result)).toBe('invalid-document-purpose');
      // Authenticate with a genuine ledger; the wrong purpose is rejected before AEAD.
      const input = { ...fixture(), scope: wrongScope };
      const frame = await Effect.runPromise(pairs.find(([p]) => p === purpose)![1](input));
      expect(code(await run(P.authenticateDocument(f.view(), wrongScope, frame)))).toBe(
        'invalid-document-purpose'
      );
    }
  });

  it('is inert and captures scope, bytes, binding and signer capability before asynchronous work', async () => {
    const input = fixture();
    const original = {
      ...openInput(input, new Uint8Array()),
      scope: { ...input.scope },
      additionalData: input.additionalData.slice(),
    };
    const epochKey = input.epochKey;
    await Effect.runPromise(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>(),
          release = yield* Deferred.make<void>();
        let called = false;
        const signer: { -readonly [K in keyof P.DeviceKeySigner]: P.DeviceKeySigner[K] } = {
          ...owner.ledgerSigner,
          signDevice: (domain: Uint8Array, encoding: Uint8Array) =>
            Effect.gen(function* () {
              called = true;
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
              return new Uint8Array(owner.device(domain, encoding));
            }),
        };
        input.signer = signer;
        const effect = P.sealRpcRequestContent(input);
        expect(called).toBe(false);
        const fiber = yield* Effect.forkChild(effect);
        yield* Deferred.await(entered);
        input.scope.resource = 'changed';
        input.plaintext.fill(99);
        input.additionalData.fill(99);
        signer.deviceId = attacker.ledgerSigner.deviceId;
        signer.signDevice = () => Effect.fail(new P.ContentError({ code: 'replacement' }));
        input.epochKey = {} as P.Bytes.EpochKey;
        yield* Deferred.succeed(release, undefined);
        const frame = yield* Fiber.join(fiber);
        expect(hex(yield* P.openRpcRequestContent({ ...original, epochKey, frame }))).toBe(
          vector.plaintext
        );
      })
    );
  });

  it('enforces existing plaintext and binding maxima before copying', async () => {
    const NativeBytes = Uint8Array;
    const oversized = new NativeBytes(16 * 1024 * 1024 + 1);
    const binding = new NativeBytes(1025);
    let copiedOversized = false;
    vi.stubGlobal(
      'Uint8Array',
      new Proxy(NativeBytes, {
        construct(target, args) {
          if (args[0] === oversized || args[0] === binding) copiedOversized = true;
          return Reflect.construct(target, args);
        },
      })
    );
    expect(
      code(
        await Effect.runPromise(
          Effect.result(P.sealRpcRequestContent({ ...fixture(), plaintext: oversized }))
        )
      )
    ).toBe('content-too-large');
    expect(
      code(
        await Effect.runPromise(
          Effect.result(P.sealRpcRequestContent({ ...fixture(), additionalData: binding }))
        )
      )
    ).toBe('invalid-content-additional-data');
    expect(copiedOversized).toBe(false);
  });

  it('releases derived leaves and plaintext scratch on signing success and failure, retaining borrowed epoch', async () => {
    for (const shouldFail of [false, true]) {
      const input = fixture();
      const derived: Crypto.ContentKey[] = [];
      const realDerive = Crypto.deriveContentKey;
      const spy = vi.spyOn(Crypto, 'deriveContentKey').mockImplementation((...args) => {
        const result = realDerive(...args);
        if (Result.isSuccess(result)) derived.push(result.success);
        return result;
      });
      const NativeBytes = Uint8Array;
      const plaintextCopies: Uint8Array[] = [];
      vi.stubGlobal(
        'Uint8Array',
        new Proxy(NativeBytes, {
          construct(target, args) {
            const out = Reflect.construct(target, args) as Uint8Array;
            if (args[0] instanceof NativeBytes && hex(args[0]) === vector.plaintext)
              plaintextCopies.push(out);
            return out;
          },
        })
      );
      if (shouldFail)
        input.signer = {
          ...input.signer,
          signDevice: () => Effect.fail(new P.ContentError({ code: 'synthetic-sign-failure' })),
        };
      const result = await Effect.runPromise(Effect.result(P.sealRpcRequestContent(input)));
      expect(Result.isFailure(result)).toBe(shouldFail);
      expect(plaintextCopies.length).toBeGreaterThan(0);
      for (const copy of plaintextCopies) expect(copy.every((n) => n === 0)).toBe(true);
      expect(hex(input.plaintext)).toBe(vector.plaintext);
      for (const key of derived)
        expect(
          code(
            Crypto.sealContentAead(
              key,
              { ...scope, purpose: 'rpc-request', docEpoch: 0, signerDeviceId: ownerId },
              new NativeBytes()
            )
          )
        ).toBe('invalid-content-key');
      expect(derived.length).toBe(1);
      expect(hex(copyEpochKeyBytes(input.epochKey))).toBe(vector.epochKey);
      spy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('releases open leaves after success and AEAD failure, and does not derive before signature verification', async () => {
    const input = fixture();
    const frame = await Effect.runPromise(P.sealRpcResponseContent(input));
    const derived: Crypto.ContentKey[] = [];
    const realDerive = Crypto.deriveContentKey;
    vi.spyOn(Crypto, 'deriveContentKey').mockImplementation((...args) => {
      const result = realDerive(...args);
      if (Result.isSuccess(result)) derived.push(result.success);
      return result;
    });
    expect(hex(read(await run(P.openRpcResponseContent(openInput(input, frame)))))).toBe(
      vector.plaintext
    );
    const changedScope = { ...scope, resource: 'realtime-target-b' };
    const rebound = resign(changedScope, 'rpc-response', frame, input.additionalData);
    expect(
      code(
        await run(P.openRpcResponseContent({ ...openInput(input, rebound), scope: changedScope }))
      )
    ).toBe('content-authentication-failed');
    const damaged = frame.slice();
    damaged[damaged.length - 1]! ^= 1;
    expect(code(await run(P.openRpcResponseContent(openInput(input, damaged))))).toBe(
      'bad-content-signature'
    );
    expect(derived.length).toBe(2);
    for (const key of derived)
      expect(
        code(
          Crypto.sealContentAead(
            key,
            { ...scope, purpose: 'rpc-response', docEpoch: 0, signerDeviceId: ownerId },
            new Uint8Array()
          )
        )
      ).toBe('invalid-content-key');
    expect(hex(copyEpochKeyBytes(input.epochKey))).toBe(vector.epochKey);
  });

  it('wipes plaintext scratch and releases the leaf after a random-source failure, allowing the next call to recover', async () => {
    const input = fixture();
    const NativeBytes = Uint8Array;
    const copies: Uint8Array[] = [];
    const derived: Crypto.ContentKey[] = [];
    const realDerive = Crypto.deriveContentKey;
    vi.spyOn(Crypto, 'deriveContentKey').mockImplementation((...args) => {
      const result = realDerive(...args);
      if (Result.isSuccess(result)) derived.push(result.success);
      return result;
    });
    vi.stubGlobal(
      'Uint8Array',
      new Proxy(NativeBytes, {
        construct(target, args) {
          const out = Reflect.construct(target, args) as Uint8Array;
          if (args[0] instanceof NativeBytes && hex(args[0]) === vector.plaintext) copies.push(out);
          return out;
        },
      })
    );
    const random = vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(() => {
      throw new Error('synthetic random failure');
    });
    expect(code(await Effect.runPromise(Effect.result(P.sealPresenceContent(input))))).toBe(
      'content-random-unavailable'
    );
    expect(copies.length).toBeGreaterThan(0);
    for (const copy of copies) expect(copy.every((n) => n === 0)).toBe(true);
    expect(
      code(
        Crypto.sealContentAead(
          derived[0]!,
          { ...scope, purpose: 'presence', docEpoch: 0, signerDeviceId: ownerId },
          new NativeBytes()
        )
      )
    ).toBe('invalid-content-key');
    random.mockRestore();
    const frame = await Effect.runPromise(P.sealPresenceContent(input));
    expect(hex(read(await run(P.openPresenceContent(openInput(input, frame)))))).toBe(
      vector.plaintext
    );
    expect(hex(input.plaintext)).toBe(vector.plaintext);
  });

  it('awaits non-cancellable native signing completion on interruption and then releases its derived leaf', async () => {
    const input = fixture();
    const derived: Crypto.ContentKey[] = [];
    const realDerive = Crypto.deriveContentKey;
    vi.spyOn(Crypto, 'deriveContentKey').mockImplementation((...args) => {
      const result = realDerive(...args);
      if (Result.isSuccess(result)) derived.push(result.success);
      return result;
    });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          input.signer = yield* P.makeDeviceKeySigner({
            signatureSeed: new Uint8Array(32).fill(owner.seed),
            encryptionPublicKey: owner.encryptionPublicKey.toBytes(),
            transportPublicKey: owner.raw,
          });
          const nativeSign = globalThis.crypto.subtle.sign.bind(globalThis.crypto.subtle);
          const entered = yield* Deferred.make<void>(),
            release = yield* Deferred.make<void>();
          vi.spyOn(globalThis.crypto.subtle, 'sign').mockImplementation(
            async (algorithm, key, message) => {
              Deferred.doneUnsafe(entered, Effect.void);
              await Effect.runPromise(Deferred.await(release));
              return nativeSign(algorithm, key, message);
            }
          );
          const fiber = yield* Effect.forkChild(P.sealRpcResponseContent(input));
          yield* Deferred.await(entered);
          fiber.interruptUnsafe();
          expect(fiber.pollUnsafe()).toBeUndefined();
          yield* Deferred.succeed(release, undefined);
          const exit = yield* Fiber.await(fiber);
          expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
          expect(
            code(
              Crypto.sealContentAead(
                derived[0]!,
                { ...scope, purpose: 'rpc-response', docEpoch: 0, signerDeviceId: ownerId },
                new Uint8Array()
              )
            )
          ).toBe('invalid-content-key');
          expect(hex(copyEpochKeyBytes(input.epochKey))).toBe(vector.epochKey);
        })
      )
    );
  });

  it('refuses to seal RPC frames with a signer whose key is not the one the ledger registered for its deviceId', async () => {
    const f = envelopeFixture(1);
    const impostor = f.phone.ledgerSigner;
    const forged: P.DeviceKeySigner = Object.freeze({
      ...impostor,
      deviceId: f.owner.ledgerSigner.deviceId,
      signDevice: impostor.signDevice.bind(impostor),
      signControl: impostor.signControl.bind(impostor),
    });
    const sealed = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const binding = yield* makeRealtimeContentBinding({
            genesis: f.context.genesis,
            resource: 'rpc:target',
            signer: forged,
            ledger: f.ledger,
            readEpochKey: () =>
              Effect.sync(() => read(P.Bytes.epochKey(copyEpochKeyBytes(f.secret)))),
          });
          return yield* Effect.result(binding.sealRequest(new Uint8Array([1, 2, 3])));
        })
      )
    );
    expect(Result.isFailure(sealed)).toBe(true);
  });

  it('seals RPC frames under the signer deviceId captured at binding creation, not re-read across awaits', async () => {
    const f = envelopeFixture(1);
    const owner = f.owner.ledgerSigner;
    const deviceId = new Uint8Array(owner.deviceId);
    const borrowed: P.DeviceKeySigner = Object.freeze({
      ...owner,
      deviceId,
      signDevice: owner.signDevice.bind(owner),
      signControl: owner.signControl.bind(owner),
    });
    const frame = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const binding = yield* makeRealtimeContentBinding({
            genesis: f.context.genesis,
            resource: 'rpc:target',
            signer: borrowed,
            ledger: f.ledger,
            readEpochKey: () =>
              Effect.sync(() => {
                deviceId.set(f.phone.deviceId.toBytes());
                return read(P.Bytes.epochKey(copyEpochKeyBytes(f.secret)));
              }),
          });
          return yield* binding.sealRequest(new Uint8Array([1, 2, 3]));
        })
      )
    );
    expect(read(P.inspectContentFrame(frame, 'rpc-request')).signerDeviceId).toBe(
      hex(f.owner.deviceId.toBytes())
    );
  });

  it('seals a notification frame only through a notification-resource binding, openable with the epoch subkey', async () => {
    const f = envelopeFixture(1);
    const make = (resource: string) =>
      makeRealtimeContentBinding({
        genesis: f.context.genesis,
        resource,
        signer: f.owner.ledgerSigner,
        ledger: f.ledger,
        readEpochKey: () => Effect.sync(() => read(P.Bytes.epochKey(copyEpochKeyBytes(f.secret)))),
      });
    const body = read(P.encodeNotificationBody({ title: 'Done', body: 'All good' }));
    const binding = read(P.notificationBinding('user-1', 'event-1'));
    const frame = await Effect.runPromise(
      Effect.scoped(Effect.flatMap(make('notification'), (b) => b.sealNotification(body, binding)))
    );
    const genesis = hex(f.context.genesis.toBytes());
    const key = read(
      P.deriveNotificationKey(
        { genesis, epoch: 0 },
        read(P.Bytes.epochKey(copyEpochKeyBytes(f.secret)))
      )
    );
    expect(
      read(
        P.openNotificationContentWithKey({
          scope: { genesis, epoch: 0 },
          key,
          frame,
          recipientUserId: 'user-1',
          eventId: 'event-1',
        })
      )
    ).toEqual({ title: 'Done', body: 'All good' });
    const refused = await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(make('rpc:target'), (b) => Effect.result(b.sealNotification(body, binding)))
      )
    );
    expect(Result.isFailure(refused)).toBe(true);
  });

  it('distinguishes active-device epoch-mismatch from revoked-device unauthorized in realtime binding', async () => {
    const f = envelopeFixture(1);
    const epochKeys = new Map<number, Uint8Array>([
      [0, copyEpochKeyBytes(f.secret)],
      [1, new Uint8Array(32).fill(0x77)],
    ]);
    const makeBinding = (signer: P.DeviceKeySigner) =>
      makeRealtimeContentBinding({
        genesis: f.context.genesis,
        resource: 'rpc:target',
        signer,
        ledger: f.ledger,
        readEpochKey: (epoch) =>
          Effect.sync(() => read(P.Bytes.epochKey(new Uint8Array(epochKeys.get(epoch)!)))),
      });

    const failureCode = (value: Result.Result<unknown, unknown>) =>
      Result.isFailure(value) && typeof value.failure === 'object' && value.failure !== null
        ? (value.failure as { readonly code?: unknown }).code
        : undefined;

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const ownerBinding = yield* makeBinding(f.owner.ledgerSigner);
          const phoneBinding = yield* makeBinding(f.phone.ledgerSigner);
          const epoch0Req = yield* ownerBinding.sealRequest(new Uint8Array([1, 2, 3]));
          const epoch0Res = yield* phoneBinding.sealResponse(new Uint8Array([4, 5, 6]), 0);

          f.append([7, 1, new Uint8Array(32).fill(91), new Uint8Array(72).fill(92)]);

          expect(failureCode(yield* Effect.result(phoneBinding.openRequest(epoch0Req)))).toBe(
            'epoch-mismatch'
          );
          expect(
            failureCode(yield* Effect.result(phoneBinding.sealResponse(new Uint8Array([7]), 0)))
          ).toBe('epoch-mismatch');
          expect(
            failureCode(
              yield* Effect.result(
                ownerBinding.openResponse(epoch0Res, hex(f.phone.deviceId.toBytes()), 1)
              )
            )
          ).toBe('epoch-mismatch');

          f.append([5, f.phone.deviceId.toBytes()]);
          expect(
            failureCode(yield* Effect.result(phoneBinding.sealRequest(new Uint8Array([8]))))
          ).toBe('unauthorized');
          expect(
            failureCode(yield* Effect.result(phoneBinding.sealResponse(new Uint8Array([8]), 0)))
          ).toBe('unauthorized');
          expect(
            failureCode(
              yield* Effect.result(
                ownerBinding.openResponse(epoch0Res, hex(f.phone.deviceId.toBytes()), 1)
              )
            )
          ).toBe('unauthorized');
        })
      )
    );
  });
});
