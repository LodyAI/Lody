import { HashMap, Result } from 'effect';
import { sha256 } from '@noble/hashes/sha2.js';
import * as Bytes from '../foundation/bytes';
import { bytesEqual, copyBytes } from '../foundation/cbor';
import { keyId } from '../foundation/identifiers';
import { ContentError } from '../foundation/errors';
import { verifyDeviceSignature } from '../crypto/p384';
import {
  HPKE_CT_BYTES,
  HPKE_ENC_BYTES,
  epochHpkeAad,
  type EpochHpkeContext,
} from '../crypto/hpke-aad';
import {
  epochHistoryPacket,
  internalViewState,
  requireLedgerContinuation,
  type LedgerView,
} from '../ledger/replay-view';
import { activeDevice, stateGet } from '../ledger/policy';

const fail = (code: string) => Result.fail(new ContentError({ code }));
export const SIGNATURE_BYTES = 96;
/** Bytes after `EpochEnvAad`: `enc(1120) || ct(48) || deviceSignature(96)` (formats-v1 §13). */
export const ENVELOPE_OVERHEAD = HPKE_ENC_BYTES + HPKE_CT_BYTES + SIGNATURE_BYTES;
export const MAX_ENVELOPE_BYTES = 2048;
export const DOMAIN = new TextEncoder().encode('lody-e2ee/epoch-env/v3\0');

/**
 * The sender deviceId a frame's AAD claims. AAD is the canonical CBOR
 * `[genesis, epoch, senderDeviceId, recipientDeviceId]`, so it ends with two
 * 34-byte `0x58 0x20 || deviceId` items. A claim only: callers must bind it to
 * a ledger device and then authenticate the frame against the full context.
 */
export function claimedEnvelopeSender(frame: Uint8Array): Bytes.DeviceId | undefined {
  if (!(frame instanceof Uint8Array)) return undefined;
  const aad = frame.length - ENVELOPE_OVERHEAD;
  if (aad < 1 + 34 + 1 + 68 || frame.length > MAX_ENVELOPE_BYTES) return undefined;
  if (
    frame[aad - 68] !== 0x58 ||
    frame[aad - 67] !== 0x20 ||
    frame[aad - 34] !== 0x58 ||
    frame[aad - 33] !== 0x20
  )
    return undefined;
  return Result.getOrUndefined(Bytes.deviceId(frame.subarray(aad - 66, aad - 34)));
}

/**
 * The P-384 signing key the ledger admitted for `deviceId`, current or retired
 * (replay keeps it for attribution). It verifies a frame's signature only; it
 * grants no sender authority.
 */
export function envelopeSenderSigningKey(
  view: LedgerView,
  deviceId: Bytes.DeviceId
): Uint8Array | undefined {
  const state = internalViewState(view);
  const record = state && stateGet(state.deviceHistory, keyId(deviceId.toBytes()));
  return record && new Uint8Array(record.signingPublicKey);
}

/** Independently expected routing, not values decoded from the incoming frame. */
export type EpochEnvelopeContext = EpochHpkeContext;

export function ownContext(input: EpochEnvelopeContext) {
  return Result.try({
    try: () =>
      Result.getOrThrow(
        Result.gen(function* () {
          return Object.freeze({
            genesis: yield* Bytes.genesisHash(input.genesis.toBytes()),
            epoch: yield* Bytes.epochNumber(input.epoch),
            sender: yield* Bytes.deviceId(input.sender.toBytes()),
            recipient: yield* Bytes.deviceId(input.recipient.toBytes()),
          });
        })
      ),
    catch: () => new ContentError({ code: 'invalid-envelope-context' }),
  });
}

export function eligibility(view: LedgerView, context: EpochEnvelopeContext) {
  return Result.gen(function* () {
    const fact = yield* Result.mapError(
      epochHistoryPacket(view, context.epoch),
      () => new ContentError({ code: 'unauthorized' })
    );
    const aad = yield* epochHpkeAad(context);
    if (!view.genesis.equals(context.genesis)) return yield* fail('content-context-mismatch');
    const state = internalViewState(view);
    if (!state || state.epoch.number !== context.epoch) return yield* fail('unauthorized');
    const sender = activeDevice(state, keyId(context.sender.toBytes()));
    const recipient = activeDevice(state, keyId(context.recipient.toBytes()));
    if (
      !sender ||
      sender.kind === 'recovery' ||
      !recipient ||
      !HashMap.has(state.members, keyId(sender.membershipId.toBytes())) ||
      !HashMap.has(state.members, keyId(recipient.membershipId.toBytes()))
    )
      return yield* fail('unauthorized');
    return {
      aad,
      recipientKey: recipient.encryptionPublicKey,
      senderKey: sender.keyBundle.signingPublicKey,
      commitment: fact.commitment,
    };
  });
}

export function recheck(before: LedgerView, after: LedgerView, context: EpochEnvelopeContext) {
  return Result.gen(function* () {
    yield* Result.mapError(
      requireLedgerContinuation(before, after),
      () => new ContentError({ code: 'unauthorized' })
    );
    const first = yield* eligibility(before, context),
      latest = yield* eligibility(after, context);
    if (
      !first.recipientKey.equals(latest.recipientKey) ||
      !bytesEqual(first.senderKey, latest.senderKey) ||
      !first.commitment.equals(latest.commitment)
    )
      return yield* fail('content-context-mismatch');
    return latest;
  });
}

/**
 * A frame whose structure and routing passed and whose device signature is still to be
 * checked by `verifyDeferredEnvelopeSignatures`; nothing is authenticated until then.
 */
export interface DeferredEnvelopeSignature {
  readonly key: Uint8Array;
  readonly frame: Uint8Array;
  readonly memo: string;
}

/**
 * Positive signature results only, keyed by signing key and the SHA-256 of the whole
 * frame (signature included): verification is a pure function of those bytes, so a
 * repeated check of the same original, such as a rotation's group before staging and
 * again before submission, is not repeated. Bounded; eviction only costs a re-check.
 */
const verifiedFrames = new Set<string>();
const VERIFIED_FRAMES_LIMIT = 16384;
export const verifiedMemoKey = (key: Uint8Array, frame: Uint8Array) =>
  `${keyId(key)}:${keyId(sha256(frame))}`;
export const rememberVerified = (memo: string) => {
  if (verifiedFrames.size >= VERIFIED_FRAMES_LIMIT) {
    const oldest = verifiedFrames.values().next();
    if (!oldest.done) verifiedFrames.delete(oldest.value);
  }
  verifiedFrames.add(memo);
};
export const importedKeys = new Map<string, Promise<CryptoKey>>();
/** Internal: drops every memoized result, as a new process starts; nothing is authenticated by it. */
export const forgetVerifiedEnvelopeSignatures = () => {
  verifiedFrames.clear();
  importedKeys.clear();
};

/**
 * Fixed outer device signature under `senderSigningKey` and expected routing
 * only; grants no ledger permission, committed publication, decryption or
 * key-possession evidence. The caller takes the key from a genuine ledger
 * ({@link envelopeSenderSigningKey}), never from the frame.
 */
export function authenticateEpochEnvelopeSignature(
  inputContext: EpochEnvelopeContext,
  senderSigningKey: Uint8Array,
  input: Uint8Array
) {
  return checkEpochEnvelope(inputContext, senderSigningKey, input, undefined);
}

/**
 * Module-internal: the checks of {@link authenticateEpochEnvelopeSignature}, with an
 * uncached signature appended to `deferred` instead of verified. Its success is not
 * authentication until `verifyDeferredEnvelopeSignatures` has checked `deferred`.
 */
export function checkEpochEnvelope(
  inputContext: EpochEnvelopeContext,
  senderSigningKey: Uint8Array,
  input: Uint8Array,
  deferred: DeferredEnvelopeSignature[] | undefined
) {
  return Result.gen(function* () {
    const context = yield* ownContext(inputContext);
    const aad = yield* epochHpkeAad(context);
    if (
      !(input instanceof Uint8Array) ||
      input.byteLength !== aad.length + ENVELOPE_OVERHEAD ||
      !bytesEqual(input.subarray(0, aad.length), aad)
    )
      return yield* fail('invalid-envelope');
    const bytes = copyBytes(input);
    const memo = verifiedMemoKey(senderSigningKey, bytes);
    if (!verifiedFrames.has(memo)) {
      if (deferred) deferred.push({ key: new Uint8Array(senderSigningKey), frame: bytes, memo });
      else {
        yield* Result.mapError(
          verifyDeviceSignature(
            senderSigningKey,
            DOMAIN,
            bytes.subarray(0, -SIGNATURE_BYTES),
            bytes.subarray(-SIGNATURE_BYTES)
          ),
          () => new ContentError({ code: 'bad-signature' })
        );
        rememberVerified(memo);
      }
    }
    return {
      enc: bytes.slice(aad.length, aad.length + HPKE_ENC_BYTES),
      ct: bytes.slice(aad.length + HPKE_ENC_BYTES, -SIGNATURE_BYTES),
    };
  });
}

/** Signature/admission only: a host cannot verify the encrypted key preimage. */
export function authenticateEpochEnvelope(
  view: LedgerView,
  inputContext: EpochEnvelopeContext,
  input: Uint8Array
) {
  return checkEligibleEpochEnvelope(view, inputContext, input, undefined);
}

/** Module-internal: {@link authenticateEpochEnvelope} with signatures deferred as in {@link checkEpochEnvelope}. */
export function checkEligibleEpochEnvelope(
  view: LedgerView,
  inputContext: EpochEnvelopeContext,
  input: Uint8Array,
  deferred: DeferredEnvelopeSignature[] | undefined
) {
  return Result.gen(function* () {
    const context = yield* ownContext(inputContext);
    const bound = yield* eligibility(view, context);
    return yield* checkEpochEnvelope(context, bound.senderKey, input, deferred);
  });
}
