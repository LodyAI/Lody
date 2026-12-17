import { Chunk, HashMap, Result } from 'effect';
import { genesisHash, type GenesisHash } from '../foundation/bytes';
import { bytesEqual, copyBytes } from '../foundation/cbor';
import { keyId } from '../foundation/identifiers';
import { verifyCompositeSync } from '../crypto/composite-signature';
import { LedgerError } from './errors';
import { activeDevice, cloneState, genesisState, hashAt, type InternalState } from './policy';
import {
  RECORD_SIGNATURE_CONTEXT,
  decodeRecord,
  decodeRecordBody,
  fail,
  fixedPositionHolds,
  hashRecordBody,
  isEpochPublication,
} from './records';
import {
  applyAuthorizedOrdinary,
  internalViewState,
  viewOf,
  type LedgerTip,
  type LedgerView,
} from './replay-view';
import { checkpointStateDigest } from './snapshot-codec';

const positioned = (position: number, bytes: Uint8Array) => (error: LedgerError) => {
  const body = error.code === 'upgrade-required' ? decodeRecordBody(bytes) : undefined;
  return new LedgerError({
    code: error.code,
    position,
    ...(body ? { head: hashRecordBody(body).toBytes() } : {}),
  });
};

function replay(
  initial: InternalState | undefined,
  anchor: GenesisHash,
  records: readonly Uint8Array[],
  checkpoint: LedgerTip
) {
  return Result.gen(function* () {
    if (
      !Number.isSafeInteger(checkpoint.length) ||
      checkpoint.length < 1 ||
      checkpoint.length !==
        (initial ? initial.hashesOffset + initial.hashes.length : 0) + records.length
    )
      return yield* fail('checkpoint-mismatch');
    let state = initial;
    for (const bytes of records) {
      const position = state ? state.hashesOffset + state.hashes.length : 0;
      const step = Result.gen(function* () {
        const record = yield* decodeRecord(bytes);
        const hash = hashRecordBody(record.bodyBytes);
        const body = record.body;
        let controlKey: Uint8Array;
        if (!state) {
          if (body.type !== 'genesis') return yield* fail('genesis-mismatch');
          if (!bytesEqual(hash.toBytes(), anchor.toBytes())) return yield* fail('wrong-anchor');
          controlKey = body.keyBundle.controlPublicKey;
        } else {
          if (body.type !== 'ordinary') return yield* fail('genesis-mismatch');
          if (!body.previousHash.equals(hashAt(state, state.hashes.length - 1)!))
            return yield* fail('wrong-parent');
          if (!fixedPositionHolds(position, body.operation))
            return yield* fail('invalid-operation');
          const signer = activeDevice(state, keyId(body.signer.toBytes()));
          if (!signer) return yield* fail('unauthorized');
          controlKey = signer.keyBundle.controlPublicKey;
        }
        yield* Result.mapError(
          verifyCompositeSync(
            controlKey,
            RECORD_SIGNATURE_CONTEXT,
            record.bodyBytes,
            record.signature.toBytes()
          ),
          (error) =>
            new LedgerError({
              code: error._tag === 'NativeSignatureError' ? 'native-unavailable' : error.code,
            })
        );
        if (body.type === 'genesis') return genesisState(body, anchor, hash);
        if (!state) return yield* fail('genesis-mismatch');
        if (body.operation.type === 'checkpoint') {
          if (body.operation.parentPosition !== position - 1)
            return yield* fail('invalid-operation');
          const digest = yield* checkpointStateDigest(state);
          if (!digest.equals(body.operation.stateDigest))
            return yield* fail('state-digest-mismatch');
        }
        yield* applyAuthorizedOrdinary(state, body);
        if (isEpochPublication(body.operation))
          state.epochPublications = HashMap.set(
            state.epochPublications ?? HashMap.empty(),
            body.operation.epoch,
            copyBytes(record.recordBytes)
          );
        state.hashes = Chunk.append(state.hashes, hash);
        return state;
      });
      state = yield* Result.mapError(step, positioned(position, bytes));
    }
    if (!state) return yield* fail('genesis-mismatch');
    if (!hashAt(state, state.hashes.length - 1)!.equals(checkpoint.head))
      return yield* fail('checkpoint-mismatch');
    return viewOf(state);
  });
}

/** Full audit from a caller-pinned genesis and expected endpoint; no URL-derived trust. */
export function verifyLedger(input: {
  readonly anchor: GenesisHash;
  readonly records: readonly Uint8Array[];
  readonly checkpoint: LedgerTip;
}): Result.Result<LedgerView, LedgerError> {
  return Result.gen(function* () {
    // Revalidate/copy trusted bytes at the boundary as well.
    const anchor = yield* Result.mapError(
      genesisHash(input.anchor.toBytes()),
      (error) => new LedgerError({ code: error.code })
    );
    return yield* replay(undefined, anchor, input.records, input.checkpoint);
  });
}

/** All-or-nothing: failed suffix leaves the preceding verified view unchanged. */
export function extendLedger(
  view: LedgerView,
  records: readonly Uint8Array[],
  checkpoint: LedgerTip
): Result.Result<LedgerView, LedgerError> {
  const state = internalViewState(view);
  return state
    ? replay(cloneState(state), state.genesis, records, checkpoint)
    : fail('unauthorized');
}

/**
 * Verify a composite control signature (formats-v1 §2.3) that a current device of this
 * genuine view made over `message` under the object domain `ctx`, using the control key
 * the ledger admitted for that deviceId. A retired or unknown device is `unauthorized`;
 * a wrong signature or key fails with the validation code. Grants nothing by itself.
 */
export function verifyDeviceControlSignature(
  view: LedgerView,
  deviceId: import('../foundation/bytes').DeviceId,
  ctx: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array
): Result.Result<void, LedgerError> {
  const state = internalViewState(view);
  if (!state) return fail('unauthorized');
  const device = activeDevice(state, keyId(deviceId.toBytes()));
  if (!device) return fail('unauthorized');
  return Result.mapError(
    verifyCompositeSync(device.keyBundle.controlPublicKey, ctx, message, signature),
    (error) =>
      new LedgerError({
        code: error._tag === 'NativeSignatureError' ? 'native-unavailable' : error.code,
      })
  );
}
