import { Effect, Exit, HashMap, Result } from 'effect';
import * as Bytes from '../foundation/bytes';
import { bytesEqual, copyBytes } from '../foundation/cbor';
import { concat } from '../foundation/concat';
import { keyId } from '../foundation/identifiers';
import { ContentError } from '../foundation/errors';
import { disposeEpochKey } from '../foundation/epoch-key';
import {
  deviceSigningInput,
  p384PublicKeyValid,
  p384SignatureValid,
  verifyDeviceSignature,
  verifyP384,
} from '../crypto/p384';
import { sha256 } from '@noble/hashes/sha2.js';
import type { DeviceKeySigner } from '../crypto/device-signer';
import {
  isEpochPublication,
  decodeRecord,
  epochHistoryPacket,
  extendLedger,
  hashRecordBytes,
  requireLedgerContinuation,
  type LedgerView,
} from '../ledger';
import { internalViewState } from '../ledger/replay';
import { activeDevice, stateGet } from '../ledger/policy';
import {
  HPKE_CT_BYTES,
  HPKE_ENC_BYTES,
  epochHpkeAad,
  sealEpochKeyHpke,
  openEpochKeyHpke,
  type EpochHpkeContext,
} from '../crypto/hpke';
import { commitEpochKey } from './history';

const fail = (code: string) => Result.fail(new ContentError({ code }));
const SIGNATURE_BYTES = 96;
/** Bytes after `EpochEnvAad`: `enc(1120) || ct(48) || deviceSignature(96)` (formats-v1 §13). */
export const ENVELOPE_OVERHEAD = HPKE_ENC_BYTES + HPKE_CT_BYTES + SIGNATURE_BYTES;
const MAX_ENVELOPE_BYTES = 2048;
const DOMAIN = new TextEncoder().encode('lody-e2ee/epoch-env/v3\0');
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
function ownContext(input: EpochEnvelopeContext) {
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
function eligibility(view: LedgerView, context: EpochEnvelopeContext) {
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
function recheck(before: LedgerView, after: LedgerView, context: EpochEnvelopeContext) {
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
 * authentication until {@link verifyDeferredEnvelopeSignatures} has checked `deferred`.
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
/**
 * A frame whose structure and routing passed and whose device signature is still to be
 * checked by {@link verifyDeferredEnvelopeSignatures}; nothing is authenticated until then.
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
const verifiedMemoKey = (key: Uint8Array, frame: Uint8Array) =>
  `${keyId(key)}:${keyId(sha256(frame))}`;
const rememberVerified = (memo: string) => {
  if (verifiedFrames.size >= VERIFIED_FRAMES_LIMIT) {
    const oldest = verifiedFrames.values().next();
    if (!oldest.done) verifiedFrames.delete(oldest.value);
  }
  verifiedFrames.add(memo);
};
/** Internal: drops every memoized result, as a new process starts; nothing is authenticated by it. */
export const forgetVerifiedEnvelopeSignatures = () => {
  verifiedFrames.clear();
  importedKeys.clear();
};
const importedKeys = new Map<string, Promise<CryptoKey>>();
const importedKey = (key: Uint8Array) => {
  const id = keyId(key);
  let found = importedKeys.get(id);
  if (!found) {
    if (importedKeys.size >= 64) importedKeys.clear();
    found = globalThis.crypto.subtle.importKey(
      'raw',
      new Uint8Array(key),
      { name: 'ECDSA', namedCurve: 'P-384' },
      false,
      ['verify']
    );
    importedKeys.set(id, found);
    found.catch(() => importedKeys.delete(id));
  }
  return found;
};
/**
 * Checks deferred device signatures with WebCrypto under the same strict key and
 * low-S rules as the synchronous verifier, importing each sender key once.
 */
export const verifyDeferredEnvelopeSignatures = (pending: readonly DeferredEnvelopeSignature[]) =>
  Effect.forEach(
    pending,
    (item) =>
      Effect.gen(function* () {
        const signature = item.frame.subarray(-SIGNATURE_BYTES);
        if (!p384PublicKeyValid(item.key) || !p384SignatureValid(signature))
          return yield* Effect.fail(new ContentError({ code: 'bad-signature' }));
        const ok = yield* Effect.tryPromise({
          try: async () =>
            globalThis.crypto.subtle.verify(
              { name: 'ECDSA', hash: 'SHA-384' },
              await importedKey(item.key),
              new Uint8Array(signature),
              deviceSigningInput(DOMAIN, item.frame.subarray(0, -SIGNATURE_BYTES))
            ),
          catch: () => new ContentError({ code: 'native-unavailable' }),
        });
        if (!ok) return yield* Effect.fail(new ContentError({ code: 'bad-signature' }));
        rememberVerified(item.memo);
        return undefined;
      }),
    { concurrency: 16, discard: true }
  );
const verifiedCandidates = new WeakMap<
  { readonly before: LedgerView; readonly record: Uint8Array },
  LedgerView
>();
/** Internal only: binds an already `extendLedger`-verified candidate poststate for multi-recipient rotation sealing. */
export function verifiedEpochCandidate(
  before: LedgerView,
  record: Uint8Array,
  proposed: LedgerView
): { readonly before: LedgerView; readonly record: Uint8Array } {
  const token = Object.freeze({ before, record: new Uint8Array(record) });
  verifiedCandidates.set(token, proposed);
  return token;
}
/** Creates one signed ciphertext only. Durable delivery/retry belongs to its owner. */
export const prepareEpochEnvelope = Effect.fnUntraced(function* <E, R>(input: {
  readonly context: EpochEnvelopeContext;
  readonly key: Bytes.EpochKey;
  readonly signer: DeviceKeySigner;
  readonly ledger: () => Effect.Effect<LedgerView, E, R>;
  /** Original signed publication; fixed replay derives its genuine candidate poststate. */
  readonly candidate?: { readonly before: LedgerView; readonly record: Uint8Array };
}) {
  const context = yield* Effect.fromResult(ownContext(input.context));
  if (
    input.candidate &&
    (!(input.candidate.record instanceof Uint8Array) ||
      input.candidate.record.length < 1 ||
      input.candidate.record.length > 8192)
  )
    return yield* Effect.fail(new ContentError({ code: 'invalid-envelope' }));
  const preverified = input.candidate ? verifiedCandidates.get(input.candidate) : undefined;
  const candidate = input.candidate && {
    before: input.candidate.before,
    record: new Uint8Array(input.candidate.record),
  };
  if (candidate) {
    const record = yield* Effect.fromResult(decodeRecord(candidate.record));
    if (
      record.body.type !== 'ordinary' ||
      !isEpochPublication(record.body.operation) ||
      record.body.operation.epoch !== context.epoch ||
      !record.body.signer.equals(context.sender)
    )
      return yield* Effect.fail(new ContentError({ code: 'unauthorized' }));
  }
  let derived: LedgerView | undefined;
  const resolveProposed = Effect.fnUntraced(function* (item: NonNullable<typeof candidate>) {
    if (derived) return derived;
    if (preverified) {
      yield* Effect.fromResult(requireLedgerContinuation(item.before, preverified));
      if (
        preverified.length !== item.before.length + 1 ||
        !preverified.head.equals(hashRecordBytes(item.record))
      )
        return yield* Effect.fail(new ContentError({ code: 'content-context-mismatch' }));
      derived = preverified;
      return derived;
    }
    derived = yield* Effect.fromResult(
      extendLedger(item.before, [item.record], {
        head: hashRecordBytes(item.record),
        length: item.before.length + 1,
      })
    );
    return derived;
  });
  const lookup = candidate
    ? () =>
        Effect.gen(function* () {
          const current = yield* input.ledger();
          yield* Effect.fromResult(requireLedgerContinuation(candidate.before, current));
          if (
            !current.head.equals(candidate.before.head) ||
            current.length !== candidate.before.length
          )
            return yield* Effect.fail(new ContentError({ code: 'content-context-mismatch' }));
          return yield* resolveProposed(candidate);
        })
    : input.ledger;
  const before = yield* lookup();
  const bound = yield* Effect.fromResult(eligibility(before, context));
  if (
    !bytesEqual(input.signer.deviceId, context.sender.toBytes()) ||
    !bytesEqual(input.signer.keyBundle.signingPublicKey, bound.senderKey)
  )
    return yield* Effect.fail(new ContentError({ code: 'unauthorized' }));
  const commitment = yield* Effect.fromResult(
    commitEpochKey(context.genesis, context.epoch, input.key)
  );
  if (!commitment.equals(bound.commitment))
    return yield* Effect.fail(new ContentError({ code: 'commitment-mismatch' }));
  const sealed = yield* sealEpochKeyHpke(bound.recipientKey, input.key, context);
  const unsigned = concat([bound.aad, sealed.enc, sealed.ct]);
  const frame = concat([unsigned, yield* input.signer.signDevice(DOMAIN, unsigned)]);
  yield* verifyP384(
    bound.senderKey,
    deviceSigningInput(DOMAIN, frame.subarray(0, -SIGNATURE_BYTES)),
    frame.subarray(-SIGNATURE_BYTES)
  ).pipe(
    Effect.mapError(
      (error) =>
        new ContentError({
          code: error._tag === 'NativeSignatureError' ? 'native-unavailable' : 'bad-signature',
        })
    )
  );
  rememberVerified(verifiedMemoKey(bound.senderKey, frame));
  const after = yield* lookup();
  yield* Effect.fromResult(recheck(before, after, context));
  if (
    sealed.enc.byteLength !== HPKE_ENC_BYTES ||
    sealed.ct.byteLength !== HPKE_CT_BYTES ||
    frame.byteLength !== bound.aad.length + ENVELOPE_OVERHEAD ||
    !bytesEqual(frame.subarray(0, bound.aad.length), bound.aad)
  )
    return yield* Effect.fail(new ContentError({ code: 'invalid-envelope' }));
  return frame;
});
/** Opens a current, authenticated exact commitment; it performs no durable install. */
export const openEpochEnvelope = Effect.fnUntraced(function* <E, R>(input: {
  readonly context: EpochEnvelopeContext;
  readonly pair: CryptoKeyPair;
  readonly frame: Uint8Array;
  readonly ledger: () => Effect.Effect<LedgerView, E, R>;
}) {
  const context = yield* Effect.fromResult(ownContext(input.context));
  if (!(input.frame instanceof Uint8Array) || input.frame.length > MAX_ENVELOPE_BYTES)
    return yield* Effect.fail(new ContentError({ code: 'invalid-envelope' }));
  const frame = copyBytes(input.frame);
  const pair = { publicKey: input.pair?.publicKey, privateKey: input.pair?.privateKey };
  const before = yield* input.ledger();
  const payload = yield* Effect.fromResult(authenticateEpochEnvelope(before, context, frame));
  const bound = yield* Effect.fromResult(eligibility(before, context));
  return yield* Effect.acquireUseRelease(
    openEpochKeyHpke(pair, bound.recipientKey, context, payload),
    (key) =>
      Effect.gen(function* () {
        const commitment = yield* Effect.fromResult(
          commitEpochKey(context.genesis, context.epoch, key)
        );
        if (!commitment.equals(bound.commitment))
          return yield* Effect.fail(new ContentError({ code: 'commitment-mismatch' }));
        const after = yield* input.ledger();
        yield* Effect.fromResult(recheck(before, after, context));
        return key;
      }),
    (key, exit) =>
      Effect.sync(() => {
        if (Exit.isFailure(exit)) disposeEpochKey(key);
      })
  );
});
