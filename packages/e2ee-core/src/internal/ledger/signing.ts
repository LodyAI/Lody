import { Effect, Result } from 'effect';
import { decodeCbor, encodeCbor, copyBytes, bytesEqual, type CborValue } from '../foundation/cbor';
import { deviceId as parseDeviceId, type DeviceId } from '../foundation/bytes';
import type { ContentError, ValidationError } from '../foundation/errors';
import type { DeviceKeySigner } from '../crypto/device-signer';
import { decodeRecord, hashRecordBody, fail, RECORD_SIGNATURE_CONTEXT } from './records';
import { LedgerError } from './errors';
import {
  authorizeUnsignedRecord,
  extendLedger,
  requireLedgerContinuation,
  type LedgerView,
} from './replay';

declare const prepared: unique symbol;
/** An ordinary record prepared against a genuine view, ready to sign exactly once. */
export interface PreparedLedgerRecord {
  readonly [prepared]: true;
  readonly signer: DeviceId;
  /** Exact body bytes the composite signature covers with `ctx = "lody-e2ee/sig/v2\0"`. */
  signingBytes(): Uint8Array;
}
const proposals = new WeakMap<
  PreparedLedgerRecord,
  { view: LedgerView; body: CborValue; bodyBytes: Uint8Array; signer: DeviceId }
>();
/** Ordinary records only. Canonical bytes/proofs/permissions checked before any signer work. */
export function prepareLedgerRecord(
  view: LedgerView,
  bodyBytes: Uint8Array
): Result.Result<PreparedLedgerRecord, LedgerError> {
  return Result.gen(function* () {
    // Runtime provenance checked before parsing an untrusted body.
    yield* authorizeView(view);
    const body = yield* Result.mapError(
      decodeCbor(bodyBytes),
      (error) => new LedgerError({ code: error.code })
    );
    const unsignedRecord = yield* Result.mapError(
      encodeCbor([body, new Uint8Array(3405)]),
      (error) => new LedgerError({ code: error.code })
    );
    const decoded = yield* decodeRecord(unsignedRecord);
    if (decoded.body.type !== 'ordinary') return yield* fail('genesis-mismatch');
    yield* authorizeUnsignedRecord(view, decoded.body);
    const proposal = Object.freeze(
      Object.assign(Object.create(null), {
        signer: decoded.body.signer,
        signingBytes: () => copyBytes(decoded.bodyBytes),
      })
    ) as PreparedLedgerRecord;
    proposals.set(proposal, {
      view,
      body,
      bodyBytes: copyBytes(decoded.bodyBytes),
      signer: decoded.body.signer,
    });
    return proposal;
  });
}
function authorizeView(view: LedgerView) {
  return requireLedgerContinuation(view, view);
}
/** Each run signs once; returned original bytes go to existing durable submission. */
export const signLedgerRecord = Effect.fnUntraced(function* (
  proposal: PreparedLedgerRecord,
  signer: DeviceKeySigner
): Effect.fn.Return<Uint8Array, LedgerError | ContentError | ValidationError> {
  const owned = proposals.get(proposal);
  if (!owned) return yield* Effect.fail(new LedgerError({ code: 'unauthorized' }));
  const key = yield* Effect.fromResult(
    Result.mapError(
      parseDeviceId(signer.deviceId),
      (error) => new LedgerError({ code: error.code })
    )
  );
  if (!bytesEqual(key.toBytes(), owned.signer.toBytes()))
    return yield* Effect.fail(new LedgerError({ code: 'unauthorized' }));
  const signature = yield* signer.signControl(RECORD_SIGNATURE_CONTEXT, owned.bodyBytes);
  const record = yield* Effect.fromResult(
    Result.mapError(
      encodeCbor([owned.body, signature]),
      (error) => new LedgerError({ code: error.code })
    )
  );
  yield* Effect.fromResult(
    extendLedger(owned.view, [record], {
      head: hashRecordBody(owned.bodyBytes),
      length: owned.view.length + 1,
    })
  );
  return record;
});
