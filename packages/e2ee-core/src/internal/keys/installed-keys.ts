import { Context, Effect, Exit, HashMap, Layer, Result, Schema, Semaphore } from 'effect';
import * as Bytes from '../foundation/bytes';
import { bytesEqual } from '../foundation/cbor';
import { copyEpochKeyBytes, disposeEpochKey } from '../foundation/epoch-key';
import { keyId } from '../foundation/identifiers';
import { epochHistoryPacket, type LedgerView } from '../ledger';
import { activeDevice } from '../ledger/policy';
import { internalViewState } from '../ledger/replay';
import { VerifiedLedger, type VerifiedLedgerError } from '../ledger/verified-ledger';
import { makeAdmissionGate, own, ownIdentity } from '../lifecycle';
import { KeyProtector } from '../../services/keys';
import { InstalledKeyStore } from '../../services/stores';
import { DeviceIdentity, WorkspaceScope } from '../../services/workspace';
import type { LocalStoreError } from '../../services/errors';
import { commitEpochKey, recoverLedgerHistory } from './history';
import type { EpochKeyError } from './history';

/**
 * An installed epoch key could not be stored or opened.
 *
 * - `missing-key`: nothing is installed for the epoch (recoverable through
 *   {@link InstalledEpochHistory} when a later key is installed).
 * - `unauthorized`: this device is not an active member device at the current
 *   ledger view, or the epoch is unknown to it.
 * - `commitment-mismatch` / `binding-mismatch`: the key or the protected blob
 *   does not match the ledger commitment or this workspace/device/epoch.
 * - `native-failed`: the {@link KeyProtector} failed.
 * - `rollback`: the ledger view regressed (see `VerifiedLedger`).
 * - `storage` / `corrupt` / `closed` / `invalid-input`: as named.
 *
 * @category Errors
 */
export class InstalledKeyError extends Schema.TaggedError<InstalledKeyError>()(
  'InstalledKeyError',
  {
    reason: Schema.Literals([
      'closed',
      'invalid-input',
      'unauthorized',
      'commitment-mismatch',
      'native-failed',
      'binding-mismatch',
      'storage',
      'corrupt',
      'rollback',
      'missing-key',
    ]),
  }
) {}
const fail = (reason: InstalledKeyError['reason']) => new InstalledKeyError({ reason });
const fromLedger = (error: VerifiedLedgerError) =>
  fail(
    error.reason === 'source' || error.reason === 'upgrade-required' ? 'unauthorized' : error.reason
  );
const fromStore = (error: LocalStoreError) =>
  fail(error.reason === 'corrupt' ? 'corrupt' : error.reason === 'closed' ? 'closed' : 'storage');

const purpose = new TextEncoder().encode('lody-e2ee/local-epoch-key/v1\0');
const HEADER = purpose.length + 32 + 32 + 4 + 32;
const SIZE = HEADER + 32;
/** Upper bound on one protected installed-key blob. */
export const MAX_PROTECTED_EPOCH_BYTES = 8192;

/**
 * The `InstalledEpochKeyBody` bytes before the key: `purpose ‖ genesis ‖ deviceId ‖ epoch ‖
 * commitment`. The device slot is `deviceId(32)` (formats-v1 §10.1), never the transport key.
 * Pinned by `test/device-local-binding-vector.json`.
 *
 * @internal
 */
export const installedEpochKeyHeader = (
  genesis: Bytes.GenesisHash,
  deviceId: Bytes.DeviceId,
  epoch: number,
  commitment: Bytes.EpochCommitment
) => {
  const body = new Uint8Array(SIZE);
  body.set(purpose);
  body.set(genesis.toBytes(), purpose.length);
  body.set(deviceId.toBytes(), purpose.length + 32);
  new DataView(body.buffer).setUint32(purpose.length + 64, epoch);
  body.set(commitment.toBytes(), purpose.length + 68);
  return body;
};
const validBlob = (blob: unknown): blob is Uint8Array =>
  blob instanceof Uint8Array && blob.length > 0 && blob.length <= MAX_PROTECTED_EPOCH_BYTES;

/**
 * Seal and open installed-key blobs for this workspace and device. The body is
 * `purpose ‖ genesis ‖ deviceId ‖ epoch ‖ commitment ‖ key`, protected as a whole
 * by {@link KeyProtector}; both directions check the commitment against the
 * newest verified ledger view before and after the native call, and wipe every
 * plaintext buffer once the native call settled. `guard` fails when the owner
 * started closing.
 *
 * Internal building block of {@link InstalledEpochKeys}.
 */
export const makeInstalledKeySealer = Effect.fnUntraced(function* (
  guard: Effect.Effect<void, InstalledKeyError> = Effect.void
) {
  const anchor = (yield* WorkspaceScope).genesis;
  const identity = ownIdentity(yield* DeviceIdentity);
  const recipient = yield* Effect.fromResult(
    Result.mapError(Bytes.deviceId(identity.ledgerSigner?.deviceId), () => fail('invalid-input'))
  );
  const ledger = yield* VerifiedLedger;
  const protector = own(yield* KeyProtector);
  const expected = Effect.fnUntraced(function* (epoch: number) {
    yield* guard;
    yield* Effect.fromResult(
      Result.mapError(Bytes.epochNumber(epoch), () => fail('invalid-input'))
    );
    const view = yield* ledger.current().pipe(Effect.mapError(fromLedger));
    yield* guard;
    return yield* Effect.fromResult(eligibleCommitment(view, recipient, epoch));
  });
  const header = (epoch: number, commitment: Bytes.EpochCommitment) =>
    installedEpochKeyHeader(anchor, recipient, epoch, commitment);
  const commitment = (epoch: number, key: Bytes.EpochKey) =>
    Effect.fromResult(
      Result.mapError(commitEpochKey(anchor, epoch, key), () => fail('invalid-input'))
    );

  const seal = Effect.fnUntraced(function* (epoch: number, key: Bytes.EpochKey) {
    const committed = yield* expected(epoch);
    if (!committed.equals(yield* commitment(epoch, key))) return yield* fail('commitment-mismatch');
    const blob = yield* Effect.acquireUseRelease(
      Effect.try({
        try: () => {
          const body = header(epoch, committed);
          const raw = copyEpochKeyBytes(key);
          try {
            body.set(raw, HEADER);
          } finally {
            raw.fill(0);
          }
          return body;
        },
        catch: () => fail('invalid-input'),
      }),
      (body) =>
        Effect.uninterruptible(protector.protect(body)).pipe(
          Effect.mapError(() => fail('native-failed')),
          Effect.flatMap((sealed) =>
            validBlob(sealed)
              ? Effect.succeed(new Uint8Array(sealed))
              : Effect.fail(fail('invalid-input'))
          )
        ),
      (body) => Effect.sync(() => body.fill(0))
    );
    if (!committed.equals(yield* expected(epoch))) return yield* fail('commitment-mismatch');
    return blob;
  });

  const open = Effect.fnUntraced(function* (epoch: number, input: Uint8Array) {
    if (!validBlob(input)) return yield* fail('invalid-input');
    const blob = new Uint8Array(input);
    const committed = yield* expected(epoch);
    return yield* Effect.acquireUseRelease(
      // Acquisition is uninterruptible: cleanup is registered before a native result can be abandoned.
      protector.unprotect(blob).pipe(Effect.mapError(() => fail('native-failed'))),
      (body) =>
        Effect.gen(function* () {
          if (
            !(body instanceof Uint8Array) ||
            body.length !== SIZE ||
            !bytesEqual(body.subarray(0, HEADER), header(epoch, committed).subarray(0, HEADER))
          )
            return yield* fail('binding-mismatch');
          return yield* Effect.acquireUseRelease(
            Effect.fromResult(
              Result.mapError(Bytes.epochKey(body.subarray(HEADER)), () => fail('invalid-input'))
            ),
            (key) =>
              Effect.gen(function* () {
                if (!committed.equals(yield* commitment(epoch, key)))
                  return yield* fail('commitment-mismatch');
                if (!committed.equals(yield* expected(epoch)))
                  return yield* fail('commitment-mismatch');
                return key;
              }),
            (key, exit) =>
              Effect.sync(() => {
                if (!Exit.isSuccess(exit)) disposeEpochKey(key);
              })
          );
        }),
      (body) =>
        Effect.sync(() => {
          if (body instanceof Uint8Array) body.fill(0);
        })
    );
  });

  return { seal, open };
});

/**
 * This device's installed epoch keys: the only owner of local key material.
 *
 * `saveAndReload` protects a key with the {@link KeyProtector}, stores it, and
 * succeeds only after the stored blob reopens to a key matching the ledger
 * commitment. `read` returns a fresh opaque key owned by the caller (dispose it).
 * Both re-check, after every asynchronous step, that this device is still an
 * active member at the newest verified ledger view.
 *
 * The receiver, distributor, publisher and history recovery all borrow this one
 * service rather than opening the store themselves.
 *
 * @category Workflows
 */
export class InstalledEpochKeys extends Context.Service<
  InstalledEpochKeys,
  {
    /** Protect and durably reload a key matching the ledger commitment; borrows `key`, which remains caller-owned. */
    saveAndReload(epoch: number, key: Bytes.EpochKey): Effect.Effect<void, InstalledKeyError>;
    /** Verify an installed key and dispose its temporary material without exporting it. */
    check(epoch: number): Effect.Effect<void, InstalledKeyError>;
    /** Open an installed key after current membership checks; the caller owns and must dispose the returned key. */
    read(epoch: number): Effect.Effect<Bytes.EpochKey, InstalledKeyError>;
  }
>()('@lody/e2ee-core/InstalledEpochKeys') {
  /**
   * Requires {@link WorkspaceScope}, {@link DeviceIdentity}, `VerifiedLedger`,
   * {@link KeyProtector} and {@link InstalledKeyStore}.
   */
  static readonly layer = Layer.effect(
    InstalledEpochKeys,
    Effect.gen(function* () {
      const store = own(yield* InstalledKeyStore);
      const gate = yield* makeAdmissionGate(() => fail('closed'));

      const { seal, open } = yield* makeInstalledKeySealer(gate.guard);
      const load = Effect.fnUntraced(function* (epoch: number) {
        yield* gate.guard;
        const blob = yield* store.load(epoch).pipe(Effect.mapError(fromStore));
        if (blob === null) return yield* fail('missing-key');
        return blob;
      });
      const openOwned = (epoch: number, blob: Uint8Array) =>
        Effect.acquireUseRelease(
          open(epoch, blob),
          () => Effect.void,
          (key) => Effect.sync(() => disposeEpochKey(key))
        );

      const saveAndReload = Effect.fnUntraced(function* (epoch: number, key: Bytes.EpochKey) {
        const existing = yield* Effect.result(load(epoch));
        let damaged: Uint8Array | undefined;
        if (Result.isSuccess(existing)) {
          const opened = yield* Effect.result(open(epoch, existing.success));
          if (Result.isSuccess(opened)) {
            disposeEpochKey(opened.success);
            return undefined;
          }
          if (opened.failure.reason === 'closed') return yield* opened.failure;
          damaged = existing.success;
        } else if (existing.failure.reason !== 'missing-key') return yield* existing.failure;
        const blob = yield* seal(epoch, key);
        if (damaged) {
          // A replacement must independently open and match the verified epoch commitment before replacing.
          yield* openOwned(epoch, blob);
        }
        yield* gate.guard;
        yield* (
          damaged ? store.replace(epoch, damaged, blob) : store.insertIfAbsent(epoch, blob)
        ).pipe(Effect.mapError(fromStore));
        // Concurrent originals still win; success requires the actual stored key.
        const stored = yield* load(epoch);
        if (!damaged || !bytesEqual(stored, blob)) {
          yield* openOwned(epoch, stored);
        }
        return undefined;
      });

      return InstalledEpochKeys.of({
        check: Effect.fn('@lody/e2ee-core/InstalledEpochKeys.check')(function* (epoch: number) {
          return yield* gate.run(Effect.flatMap(load(epoch), (blob) => openOwned(epoch, blob)));
        }),
        saveAndReload: Effect.fn('@lody/e2ee-core/InstalledEpochKeys.saveAndReload')(function* (
          epoch: number,
          key: Bytes.EpochKey
        ) {
          return yield* gate.run(saveAndReload(epoch, key));
        }),
        read: Effect.fn('@lody/e2ee-core/InstalledEpochKeys.read')(function* (epoch: number) {
          return yield* gate.run(Effect.flatMap(load(epoch), (blob) => open(epoch, blob)));
        }),
      });
    })
  );
}

/** Commitment for `epoch` if `recipient` is an active member device at `view`. */
function eligibleCommitment(view: LedgerView, recipient: Bytes.DeviceId, epoch: number) {
  return Result.gen(function* () {
    const packet = yield* Result.mapError(epochHistoryPacket(view, epoch), () =>
      fail('unauthorized')
    );
    const state = internalViewState(view);
    if (!state) return yield* Result.fail(fail('unauthorized'));
    const device = activeDevice(state, keyId(recipient.toBytes()));
    if (!device || !HashMap.has(state.members, keyId(device.membershipId.toBytes())))
      return yield* Result.fail(fail('unauthorized'));
    return packet.commitment;
  });
}

type CacheGeneration = number & { readonly __brand: 'CacheGeneration' };
const MAX_CACHED_KEYS = 32;

const makeEpochKeyCache = Effect.fnUntraced(function* (isClosed: () => boolean) {
  const entries = new Map<number, Uint8Array>();
  let head: Uint8Array | null = null;
  let length = -1;
  let gen = 0 as CacheGeneration;
  const deleteEpoch = (epoch: number) => {
    const raw = entries.get(epoch);
    if (raw) {
      raw.fill(0);
      entries.delete(epoch);
    }
  };
  const wipe = () => {
    gen = (gen + 1) as CacheGeneration;
    for (const raw of entries.values()) raw.fill(0);
    entries.clear();
    head = null;
    length = -1;
  };
  const syncView = (view: LedgerView): CacheGeneration => {
    const headBytes = view.head.toBytes();
    if (length !== view.length || !head || !bytesEqual(head, headBytes)) {
      wipe();
      head = headBytes;
      length = view.length;
    }
    return gen;
  };
  const wipeIfAuthorityFailure = (err: InstalledKeyError) => {
    if (err.reason === 'unauthorized' || err.reason === 'rollback' || err.reason === 'closed')
      wipe();
  };
  const put = (
    startGeneration: CacheGeneration,
    view: LedgerView,
    epoch: number,
    key: Bytes.EpochKey
  ) => {
    if (isClosed() || startGeneration !== gen) return;
    syncView(view);
    deleteEpoch(epoch);
    if (entries.size >= MAX_CACHED_KEYS) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) deleteEpoch(oldest);
    }
    entries.set(epoch, copyEpochKeyBytes(key));
  };
  return {
    get: (epoch: number) => entries.get(epoch),
    generation: () => gen,
    syncView,
    put,
    wipe,
    wipeIfAuthorityFailure,
  };
});

/**
 * Backward recovery of older epoch keys from the newest installed key and the
 * signed history packets in the ledger.
 *
 * `read(epoch)` returns an installed key, or — only when it is genuinely
 * missing — validates the whole chain from the newest installed key, saves the
 * recovered keys, and returns the requested one. Corrupt, permission or storage
 * failures are never "recovered". This restores installed history only; it is
 * not a vault and does not reconstruct historical sender envelopes.
 *
 * @category Workflows
 */
export class InstalledEpochHistory extends Context.Service<
  InstalledEpochHistory,
  {
    /** Validate the full chain and install every recoverable older key. */
    recover(): Effect.Effect<readonly number[], InstalledKeyError | EpochKeyError>;
    /** Read an owned key, recovering only genuinely missing history; permission, corruption and protection failures propagate. */
    read(epoch: number): Effect.Effect<Bytes.EpochKey, InstalledKeyError | EpochKeyError>;
    /** Synchronously wipe and evict any in-memory cached epoch key material. */
    invalidate(): void;
  }
>()('@lody/e2ee-core/InstalledEpochHistory') {
  /** Requires `VerifiedLedger` and {@link InstalledEpochKeys}. */
  static readonly layer = Layer.effect(
    InstalledEpochHistory,
    Effect.gen(function* () {
      const ledger = yield* VerifiedLedger;
      const installed = yield* InstalledEpochKeys;
      let gateClosed = () => false;
      const cache = yield* makeEpochKeyCache(() => gateClosed());
      yield* Effect.addFinalizer(() => Effect.sync(cache.wipe));
      const gate = yield* makeAdmissionGate(() => fail('closed'));
      gateClosed = gate.isClosed;
      yield* Effect.addFinalizer(() => Effect.sync(cache.wipe));
      const recoverSerial = yield* Semaphore.make(1);
      const finalizeRead = (
        startGeneration: CacheGeneration,
        view: LedgerView,
        epoch: number,
        key: Bytes.EpochKey
      ) =>
        Effect.gen(function* () {
          if (gate.isClosed()) {
            cache.wipe();
            return yield* fail('closed');
          }
          if (startGeneration !== cache.generation()) {
            for (let attempt = 0; ; attempt++) {
              const stable = cache.generation();
              const rechecked = yield* Effect.result(installed.check(epoch));
              if (Result.isFailure(rechecked)) {
                cache.wipeIfAuthorityFailure(rechecked.failure);
                return yield* rechecked.failure;
              }
              if (gate.isClosed()) {
                cache.wipe();
                return yield* fail('closed');
              }
              if (cache.generation() === stable) return key;
              if (attempt >= 15) {
                cache.wipe();
                return yield* fail('unauthorized');
              }
            }
          }
          cache.put(startGeneration, view, epoch, key);
          return key;
        });
      const readAndFinalize = (startGeneration: CacheGeneration, view: LedgerView, epoch: number) =>
        Effect.acquireUseRelease(
          installed.read(epoch),
          (key) => finalizeRead(startGeneration, view, epoch, key),
          (key, exit) =>
            Exit.isSuccess(exit) ? Effect.void : Effect.sync(() => disposeEpochKey(key))
        );
      const current = Effect.fnUntraced(function* () {
        yield* gate.guard;
        const view = yield* ledger.current().pipe(
          Effect.tapError(() => Effect.sync(cache.wipe)),
          Effect.mapError(fromLedger)
        );
        yield* gate.guard;
        return view;
      });
      const newestInstalled = Effect.fnUntraced(function* (view: LedgerView, minimum: number) {
        const state = internalViewState(view);
        if (!state) return yield* fail('unauthorized');
        for (let epoch = state.epoch.number; epoch >= minimum; epoch--) {
          const result = yield* Effect.result(installed.read(epoch));
          if (Result.isSuccess(result)) return { epoch, key: result.success };
          if (result.failure.reason !== 'missing-key') return yield* result.failure;
        }
        return yield* fail('missing-key');
      });
      const recover = (
        view: LedgerView,
        minimum = Math.min(1, internalViewState(view)?.epoch.number ?? 1),
        cacheGeneration?: CacheGeneration
      ) =>
        Effect.acquireUseRelease(
          newestInstalled(view, minimum),
          ({ epoch: startEpoch, key: latest }) =>
            Effect.acquireUseRelease(
              Effect.fromResult(recoverLedgerHistory(view, latest, startEpoch)),
              (keys) =>
                Effect.gen(function* () {
                  for (const [epoch, key] of keys) {
                    const checked = yield* current();
                    if (epoch !== startEpoch) yield* installed.saveAndReload(epoch, key);
                    if (cacheGeneration !== undefined)
                      cache.put(cacheGeneration, checked, epoch, key);
                  }
                  return [...keys.keys()];
                }),
              (keys) =>
                Effect.sync(() => {
                  for (const key of keys.values()) disposeEpochKey(key);
                })
            ),
          ({ key }) => Effect.sync(() => disposeEpochKey(key))
        );
      return InstalledEpochHistory.of({
        invalidate: cache.wipe,
        recover: Effect.fn('@lody/e2ee-core/InstalledEpochHistory.recover')(function* () {
          return yield* gate.run(recoverSerial.withPermit(Effect.flatMap(current(), recover)));
        }),
        read: Effect.fn('@lody/e2ee-core/InstalledEpochHistory.read')(function* (epoch: number) {
          return yield* gate.run(
            Effect.gen(function* () {
              const view = yield* current();
              const readGeneration = cache.syncView(view);
              const hit = cache.get(epoch);
              if (hit) {
                if (gate.isClosed()) {
                  cache.wipe();
                  return yield* fail('closed');
                }
                return yield* Effect.fromResult(
                  Result.mapError(Bytes.epochKey(hit), () => fail('invalid-input'))
                );
              }
              const existing = yield* Effect.result(readAndFinalize(readGeneration, view, epoch));
              if (Result.isSuccess(existing)) return existing.success;
              // Retry only genuinely missing installed data, never corrupt/permission/storage failures.
              if (existing.failure.reason !== 'missing-key') {
                cache.wipeIfAuthorityFailure(existing.failure);
                return yield* existing.failure;
              }
              yield* Effect.fromResult(
                Result.mapError(Bytes.epochNumber(epoch), () => fail('invalid-input'))
              );
              const state = internalViewState(view);
              if (!state || epoch > state.epoch.number) return yield* existing.failure;
              return yield* recoverSerial.withPermit(
                Effect.gen(function* () {
                  const retryView = yield* current();
                  const retryGeneration = cache.syncView(retryView);
                  const retry = yield* Effect.result(
                    readAndFinalize(retryGeneration, retryView, epoch)
                  );
                  if (Result.isSuccess(retry)) return retry.success;
                  if (retry.failure.reason !== 'missing-key') {
                    cache.wipeIfAuthorityFailure(retry.failure);
                    return yield* retry.failure;
                  }
                  const latestView = yield* current();
                  const latestState = internalViewState(latestView);
                  if (!latestState || epoch > latestState.epoch.number) return yield* retry.failure;
                  const recoveredGeneration = cache.syncView(latestView);
                  yield* recover(latestView, epoch + 1, recoveredGeneration);
                  const recoveredHit = cache.get(epoch);
                  if (
                    recoveredHit &&
                    recoveredGeneration === cache.generation() &&
                    !gate.isClosed()
                  ) {
                    return yield* Effect.fromResult(
                      Result.mapError(Bytes.epochKey(recoveredHit), () => fail('invalid-input'))
                    );
                  }
                  return yield* readAndFinalize(recoveredGeneration, latestView, epoch);
                })
              );
            })
          );
        }),
      });
    })
  );
}
