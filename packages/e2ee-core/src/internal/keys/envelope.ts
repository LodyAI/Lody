import { Effect, Exit, Result } from 'effect';
import type * as Bytes from '../foundation/bytes';
import { bytesEqual, copyBytes } from '../foundation/cbor';
import { concat } from '../foundation/concat';
import { keyId } from '../foundation/identifiers';
import { ContentError } from '../foundation/errors';
import { disposeEpochKey } from '../foundation/epoch-key';
import {
  deviceSigningInput,
  p384PublicKeyValid,
  p384SignatureValid,
  verifyP384,
} from '../crypto/p384';
import type { DeviceKeySigner } from '../crypto/device-signer';
import { isEpochPublication, decodeRecord, hashRecordBytes } from '../ledger/records';
import { extendLedger } from '../ledger/replay-sync';
import { requireLedgerContinuation, type LedgerView } from '../ledger/replay-view';
import { HPKE_CT_BYTES, HPKE_ENC_BYTES } from '../crypto/hpke-aad';
import { openEpochKeyHpke, sealEpochKeyHpke } from '../crypto/hpke';
import { commitEpochKey } from './history';
import {
  DOMAIN,
  ENVELOPE_OVERHEAD,
  MAX_ENVELOPE_BYTES,
  SIGNATURE_BYTES,
  authenticateEpochEnvelope,
  authenticateEpochEnvelopeSignature,
  checkEligibleEpochEnvelope,
  checkEpochEnvelope,
  claimedEnvelopeSender,
  eligibility,
  envelopeSenderSigningKey,
  forgetVerifiedEnvelopeSignatures,
  importedKeys,
  ownContext,
  recheck,
  rememberVerified,
  verifiedMemoKey,
  type DeferredEnvelopeSignature,
  type EpochEnvelopeContext,
} from './envelope-auth';

export {
  ENVELOPE_OVERHEAD,
  authenticateEpochEnvelope,
  authenticateEpochEnvelopeSignature,
  checkEligibleEpochEnvelope,
  checkEpochEnvelope,
  claimedEnvelopeSender,
  envelopeSenderSigningKey,
  forgetVerifiedEnvelopeSignatures,
  type DeferredEnvelopeSignature,
  type EpochEnvelopeContext,
};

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
