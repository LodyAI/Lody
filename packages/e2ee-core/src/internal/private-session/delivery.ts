import { Effect, Result } from 'effect';
import { DeviceIdentity } from '../../services/workspace';
import { VerifiedLedger } from '../ledger/verified-ledger';
import {
  historicalDeviceIdentity,
  historicalDeviceSigningKey,
  internalViewState,
  requireLedgerContinuation,
  type LedgerView,
} from '../ledger/replay-view';
import { activeDevice, stateGet } from '../ledger/policy';
import { captureDeviceKeySigner } from '../crypto/device-signer';
import { P384_SIGNATURE_BYTES, verifyDeviceSignatureEffect } from '../crypto/p384';
import { HPKE_CT_BYTES, HPKE_ENC_BYTES } from '../crypto/hpke-aad';
import { openXWingHpkeBase, sealXWingHpkeBase } from '../crypto/xwing';
import { bytesEqual } from '../foundation/cbor';
import { concat } from '../foundation/concat';
import { borrowEncryptionSeed } from '../foundation/encryption-handle';
import { ContentError } from '../foundation/errors';
import { deviceId } from '../foundation/bytes';
import { keyId } from '../foundation/identifiers';
import {
  borrow,
  isControl,
  bytes,
  canonicalId,
  domain,
  failure,
  ownerContext,
  pairContext,
  random,
  readContext,
  retain,
  validOwner,
  validScope,
  type Owner,
  type Pair,
  type Scope,
  type UserSecret,
  type PairSecret,
  type ReadingSecret,
} from './keys';

/** The recipient reconstructs this route from an approved local target, not from mailbox bytes. */
export type Delivery =
  | { readonly kind: 'user'; readonly scope: Owner }
  | { readonly kind: 'pair'; readonly scope: Pair }
  | { readonly kind: 'read'; readonly scope: Scope };

type Secret = UserSecret | PairSecret | ReadingSecret;
const hpkeInfo = domain('hpke');
const signatureDomain = domain('delivery');
const signatureSize = P384_SIGNATURE_BYTES;
const sealedSize = HPKE_ENC_BYTES + HPKE_CT_BYTES;
const denied = () => new ContentError({ code: 'unauthorized' });

function route(delivery: Delivery, sender: string, recipient: string) {
  if (!canonicalId(sender, 32) || !canonicalId(recipient, 32) || !validOwner(delivery.scope))
    return failure('invalid-private-route');
  const prefix = [bytes(sender), bytes(recipient)];
  switch (delivery.kind) {
    case 'user':
      return Result.succeed(concat([Uint8Array.of(1), ...prefix, ownerContext(delivery.scope)]));
    case 'pair':
      return delivery.scope.machine === recipient
        ? Result.succeed(concat([Uint8Array.of(2), ...prefix, pairContext(delivery.scope)]))
        : failure('invalid-private-route');
    case 'read':
      return validScope(delivery.scope)
        ? Result.succeed(concat([Uint8Array.of(3), ...prefix, readContext(delivery.scope)]))
        : failure('invalid-private-route');
    default:
      return failure('invalid-private-route');
  }
}

function eligible(
  view: LedgerView,
  delivery: Delivery,
  sender: string,
  recipient: string,
  historical = false
) {
  const state = internalViewState(view);
  if (!state || keyId(view.genesis.toBytes()) !== delivery.scope.genesis)
    return Result.fail(denied());
  const from = activeDevice(state, sender),
    to = activeDevice(state, recipient);
  // A retained machine branch or a grant for verified history survives issuer
  // retirement. This never permits fresh branch admission or outgoing delivery.
  if (historical && delivery.kind !== 'user') {
    const id = deviceId(bytes(sender));
    if (Result.isFailure(id)) return Result.fail(denied());
    const author = historicalDeviceIdentity(view, id.success);
    const key = historicalDeviceSigningKey(view, id.success);
    if (
      Result.isFailure(author) ||
      Result.isFailure(key) ||
      author.success.kind !== 'personal' ||
      keyId(author.success.memberInstance.toBytes()) !== delivery.scope.member ||
      !to ||
      !stateGet(state.members, keyId(to.membershipId.toBytes())) ||
      (delivery.kind === 'pair'
        ? to.kind !== 'machine' || recipient !== delivery.scope.machine
        : to.kind !== 'personal')
    )
      return Result.fail(denied());
    return Result.succeed({
      senderKey: key.success,
      recipientKey: to.encryptionPublicKey.toBytes(),
    });
  }
  const member = stateGet(state.members, delivery.scope.member);
  if (
    !from ||
    !to ||
    !member ||
    member.role === 'guest' ||
    from.kind !== 'personal' ||
    keyId(from.membershipId.toBytes()) !== delivery.scope.member ||
    !stateGet(state.members, keyId(to.membershipId.toBytes()))
  )
    return Result.fail(denied());
  if (
    delivery.kind === 'pair'
      ? to.kind !== 'machine' || recipient !== delivery.scope.machine
      : to.kind !== 'personal' ||
        (delivery.kind === 'user' && !to.membershipId.equals(from.membershipId))
  )
    return Result.fail(denied());
  return Result.succeed({
    senderKey: from.keyBundle.signingPublicKey,
    recipientKey: to.encryptionPublicKey.toBytes(),
  });
}

const verify = (key: Uint8Array, unsigned: Uint8Array, signature: Uint8Array) =>
  verifyDeviceSignatureEffect(key, signatureDomain, unsigned, signature).pipe(
    Effect.mapError(
      (cause) =>
        new ContentError({
          code: cause._tag === 'NativeSignatureError' ? 'native-unavailable' : 'bad-signature',
        })
    )
  );

function seal(raw: Uint8Array, pk: Uint8Array, aad: Uint8Array) {
  return Result.flatMap(random(64), (ekm) => {
    try {
      const box = sealXWingHpkeBase(pk, ekm, hpkeInfo, aad, raw);
      return box ? Result.succeed(concat([aad, box.enc, box.ct])) : failure('private-seal-failed');
    } finally {
      ekm.fill(0);
    }
  });
}

/**
 * Produce one immutable signed envelope. Persist and retry these exact bytes.
 * Only the owner's current personal device can deliver a branch to the named
 * machine, a user secret to another personal device of the same membership,
 * or an explicitly shared reading secret to one personal device.
 */
export const prepareDelivery = Effect.fn('@lody/e2ee-core/PrivateSessions.prepareDelivery')(
  function* (key: Secret, recipient: string) {
    const delivery: Delivery = key;
    if ((key.kind === 'read' && isControl(key)) || !borrow(key.kind, key)) return yield* denied();
    const signer = captureDeviceKeySigner((yield* DeviceIdentity).ledgerSigner);
    const sender = keyId(signer.deviceId);
    const ledger = yield* VerifiedLedger;
    const aad = yield* Effect.fromResult(route(delivery, sender, recipient));
    const before = yield* ledger.current();
    const bound = yield* Effect.fromResult(eligible(before, delivery, sender, recipient));
    const secret = borrow(delivery.kind, key);
    if (!secret || !bytesEqual(signer.keyBundle.signingPublicKey, bound.senderKey))
      return yield* denied();
    const unsigned = yield* Effect.fromResult(seal(secret, bound.recipientKey, aad));
    const signature = yield* signer.signDevice(signatureDomain, new Uint8Array(unsigned));
    yield* verify(bound.senderKey, unsigned, signature);
    const after = yield* ledger.current();
    yield* Effect.fromResult(requireLedgerContinuation(before, after));
    yield* Effect.fromResult(eligible(after, delivery, sender, recipient));
    return concat([unsigned, signature]);
  }
);

function unseal(
  delivery: Delivery,
  pair: CryptoKeyPair,
  expected: Uint8Array,
  aad: Uint8Array,
  sealed: Uint8Array
) {
  return Result.try({
    try: () => {
      const borrowed = borrowEncryptionSeed(pair);
      if (!borrowed) throw denied();
      try {
        if (!bytesEqual(borrowed.publicKey.toBytes(), expected)) throw denied();
        const raw = openXWingHpkeBase(
          borrowed.seed,
          sealed.subarray(0, HPKE_ENC_BYTES),
          hpkeInfo,
          aad,
          sealed.subarray(HPKE_ENC_BYTES)
        );
        if (!raw) throw denied();
        switch (delivery.kind) {
          case 'user':
            return retain<UserSecret>('user', delivery.scope, raw);
          case 'pair':
            return retain<PairSecret>('pair', delivery.scope, raw);
          case 'read':
            return retain<ReadingSecret>('read', delivery.scope, raw);
        }
      } finally {
        borrowed.release();
      }
    },
    catch: () => new ContentError({ code: 'private-open-failed' }),
  });
}

const authenticate = Effect.fnUntraced(function* (
  expected: Delivery,
  sender: string,
  recipient: string,
  original: Uint8Array,
  historical = false
) {
  const delivery = Object.freeze({
    kind: expected.kind,
    scope: Object.freeze({ ...expected.scope }),
  }) as Delivery;
  const aad = yield* Effect.fromResult(route(delivery, sender, recipient));
  if (
    !(original instanceof Uint8Array) ||
    original.length !== aad.length + sealedSize + signatureSize
  )
    return yield* new ContentError({ code: 'invalid-private-envelope' });
  const frame = new Uint8Array(original);
  if (!bytesEqual(frame.subarray(0, aad.length), aad)) return yield* denied();
  const ledger = yield* VerifiedLedger;
  const before = yield* ledger.current();
  const bound = yield* Effect.fromResult(eligible(before, delivery, sender, recipient, historical));
  const unsigned = frame.subarray(0, -signatureSize);
  yield* verify(bound.senderKey, unsigned, frame.subarray(-signatureSize));
  const after = yield* ledger.current();
  yield* Effect.fromResult(requireLedgerContinuation(before, after));
  const current = yield* Effect.fromResult(
    eligible(after, delivery, sender, recipient, historical)
  );
  return {
    delivery,
    recipientKey: current.recipientKey,
    aad,
    sealed: unsigned.subarray(aad.length),
  };
});

/**
 * Revalidate a retained outgoing original and current eligibility before retry.
 * This does not approve a recipient, publish a grant or resign on a lost reply.
 */
export const verifyOutgoing = Effect.fn('@lody/e2ee-core/PrivateSessions.verifyOutgoing')(
  function* (expected: Delivery, recipient: string, original: Uint8Array) {
    const sender = keyId((yield* DeviceIdentity).ledgerSigner.deviceId);
    yield* authenticate(expected, sender, recipient, original);
  }
);

/**
 * Authenticate a targeted original and open it with the local opaque device handle.
 * The caller owns the returned secret and must dispose it after use. No mailbox
 * row, successful open or key possession grants write or execution permission.
 */
export const receiveDelivery = Effect.fn('@lody/e2ee-core/PrivateSessions.receiveDelivery')(
  function* (expected: Delivery, sender: string, original: Uint8Array, source?: 'retained-branch') {
    const identity = yield* DeviceIdentity;
    const pair = identity.encryptionKeyPair;
    const recipient = keyId(identity.ledgerSigner.deviceId);
    const { delivery, recipientKey, aad, sealed } = yield* authenticate(
      expected,
      sender,
      recipient,
      original,
      expected.kind === 'read' || (expected.kind === 'pair' && source === 'retained-branch')
    );
    return yield* Effect.fromResult(unseal(delivery, pair, recipientKey, aad, sealed));
  }
);
