import { Deferred, Effect, Result } from 'effect';
import * as Bytes from '../../internal/foundation/bytes';
import { ContentError } from '../../internal/foundation/errors';
import { disposeEpochKey } from '../../internal/foundation/epoch-key';
import { inspectContentFrame } from '../../internal/foundation/content-format';
import { captureDeviceKeySigner, type DeviceKeySigner } from '../../internal/crypto/device-signer';
import {
  historicalDeviceSigningKey,
  requireLedgerContinuation,
  type DeviceIdHex,
  type LedgerView,
} from '../../internal/ledger';
import {
  openRpcRequestContent,
  openRpcResponseContent,
  sealRpcRequestContent,
  sealRpcResponseContent,
  sealNotificationContent,
} from '../../internal/content/realtime';

/** Scoped opaque RPC crypto for trusted hosts. The caller supplies an independently
 * bound resource and enforces machine ownership, body limits, expiry, freshness,
 * correlation and method authorization. This binding admits current non-recovery readers;
 * only execution methods require write authority and an execution journal. Never expose this as arbitrary-sign IPC.
 * Each key read transfers ownership; all keys and temporary plaintext are released.
 * The containing Scope drains admitted crypto before custody may close. */
export const makeRealtimeContentBinding = Effect.fnUntraced(function* (input: {
  readonly genesis: Bytes.GenesisHash;
  readonly resource: string;
  /** The device's post-quantum signer; frames carry its deviceId and P-384 signature. */
  readonly signer: DeviceKeySigner;
  readonly ledger: () => Effect.Effect<LedgerView, unknown>;
  readonly readEpochKey: (epoch: number) => Effect.Effect<Bytes.EpochKey, unknown>;
}) {
  const active = new Set<Deferred.Deferred<void>>();
  let closed = false;
  const fail = (code: 'unauthorized' | 'epoch-mismatch' = 'unauthorized') =>
    new ContentError({ code: closed ? 'closed' : code });
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      closed = true;
      for (const done of active) yield* Deferred.await(done);
    })
  );
  const lease = <A, E, R>(work: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.gen(function* () {
        if (closed) yield* fail();
        const done = yield* Deferred.make<void>();
        active.add(done);
        return done;
      }),
      () => work,
      (done) =>
        Effect.gen(function* () {
          active.delete(done);
          yield* Deferred.succeed(done, undefined);
        })
    );
  const current = Effect.fnUntraced(function* () {
    if (closed) yield* fail();
    const view = yield* input.ledger();
    yield* Effect.fromResult(requireLedgerContinuation(view, view));
    if (closed || !view.genesis.equals(input.genesis)) yield* fail();
    return view;
  });
  const signer = captureDeviceKeySigner(input.signer);
  const self = hex(signer.deviceId);
  const permitted = (view: LedgerView, signer: string) =>
    Effect.gen(function* () {
      const state = view.inspectState();
      const device = state.devices.get(signer as DeviceIdHex);
      if (
        !device ||
        device.kind === 'recovery' ||
        !state.members.has(hex(device.membershipId.toBytes()))
      )
        yield* fail();
    });

  const withKey = <A, E, R>(epoch: number, work: (key: Bytes.EpochKey) => Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(input.readEpochKey(epoch), work, (key) =>
      Effect.sync(() => disposeEpochKey(key))
    );
  const seal = (
    plaintext: Uint8Array,
    purpose: 'request' | 'response' | 'notification',
    epoch?: number,
    additionalData?: Uint8Array
  ) =>
    lease(
      Effect.acquireUseRelease(
        Effect.sync(() => Uint8Array.from(plaintext)),
        (owned) =>
          Effect.gen(function* () {
            const view = yield* current();
            yield* permitted(view, self);
            const selected = epoch ?? view.inspectState().epoch.number;
            if (selected !== view.inspectState().epoch.number) yield* fail('epoch-mismatch');
            const registeredSigningKey = yield* Effect.fromResult(
              Result.mapError(
                Result.flatMap(Bytes.deviceId(signer.deviceId), (deviceId) =>
                  historicalDeviceSigningKey(view, deviceId)
                ),
                () => fail()
              )
            );
            const frame = yield* withKey(selected, (epochKey) =>
              (purpose === 'request'
                ? sealRpcRequestContent
                : purpose === 'notification'
                  ? sealNotificationContent
                  : sealRpcResponseContent)({
                scope: {
                  genesis: hex(input.genesis.toBytes()),
                  resource: input.resource,
                  epoch: selected,
                },
                epochKey,
                signer,
                registeredSigningKey,
                plaintext: owned,
                ...(additionalData ? { additionalData } : {}),
              })
            );
            const latest = yield* current();
            yield* Effect.fromResult(requireLedgerContinuation(view, latest));
            yield* permitted(latest, self);
            if (latest.inspectState().epoch.number !== selected) yield* fail('epoch-mismatch');
            return frame;
          }),
        (owned) => Effect.sync(() => owned.fill(0))
      )
    );
  const open = (
    frame: Uint8Array,
    purpose: 'request' | 'response',
    expected?: string,
    epoch?: number
  ) =>
    lease(
      Effect.gen(function* () {
        const view = yield* current();
        const contentPurpose = purpose === 'request' ? 'rpc-request' : 'rpc-response';
        const metadata = yield* Effect.fromResult(inspectContentFrame(frame, contentPurpose));
        const signer = metadata.signerDeviceId;
        if (expected !== undefined && signer !== expected) yield* fail();
        yield* permitted(view, signer);
        const signingPublicKey = yield* Effect.fromResult(
          Result.mapError(
            Result.flatMap(
              Bytes.deviceId(Uint8Array.from(signer.match(/../g)!, (byte) => parseInt(byte, 16))),
              (deviceId) => historicalDeviceSigningKey(view, deviceId)
            ),
            () => fail()
          )
        );
        const selected = epoch ?? view.inspectState().epoch.number;
        if (metadata.epoch !== selected) yield* fail('epoch-mismatch');
        const scope = {
          genesis: hex(input.genesis.toBytes()),
          resource: input.resource,
          epoch: selected,
        };
        const plaintext = yield* withKey(selected, (epochKey) =>
          (purpose === 'request' ? openRpcRequestContent : openRpcResponseContent)({
            scope,
            epochKey,
            expectedSigner: { deviceId: signer, signingPublicKey },
            frame,
          })
        );
        yield* Effect.gen(function* () {
          const latest = yield* current();
          yield* Effect.fromResult(requireLedgerContinuation(view, latest));
          yield* permitted(latest, signer);
          if (purpose === 'request' && latest.inspectState().epoch.number !== selected)
            yield* fail('epoch-mismatch');
        }).pipe(Effect.onError(() => Effect.sync(() => plaintext.fill(0))));
        return { plaintext, signer, epoch: selected };
      })
    );
  return {
    /** Seal current-epoch purpose 8; retain the returned original before send. */
    sealRequest: (plaintext: Uint8Array) => seal(plaintext, 'request'),
    /** Seal purpose 9 at the original request epoch; incompatible rotation refuses. */
    sealResponse: (plaintext: Uint8Array, epoch: number) => seal(plaintext, 'response', epoch),
    /** Seal a push-notification frame (purpose 11) at the current epoch. Only a binding created
     * for the resource `notification` may call it; the relay sees ciphertext only. */
    sealNotification: (plaintext: Uint8Array, additionalData: Uint8Array) =>
      input.resource === 'notification'
        ? seal(plaintext, 'notification', undefined, additionalData)
        : Effect.fail(fail()),
    /** Authenticate current purpose 8; returned plaintext is caller-owned and must be wiped. */
    openRequest: (frame: Uint8Array) => open(frame, 'request'),
    /** Authenticate purpose 9 against the original target signer (deviceId hex) and epoch, still currently valid. */
    openResponse: (frame: Uint8Array, signer: string, epoch: number) =>
      open(frame, 'response', signer, epoch),
  };
});

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
