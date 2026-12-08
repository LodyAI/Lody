import { Effect, Result } from 'effect';
import { genesisHash, recordHash, type GenesisHash } from '../foundation/bytes';
import { keyId } from '../foundation/identifiers';
import { verifyComposite } from '../crypto/composite-signature';
import { deviceIdOf } from '../crypto/device-keys';
import { LedgerError } from './errors';
import { activeDevice } from './policy';
import {
  RECORD_SIGNATURE_CONTEXT,
  decodeRecord,
  decodeRecordBody,
  hashRecordBody,
} from './records';
import { extendLedger, verifyLedger } from './replay-sync';
import {
  internalViewState,
  requireLedgerContinuation,
  type LedgerTip,
  type LedgerView,
} from './replay-view';

/** Full audit for I/O workflows. Same strict replay kernel, bounded owned input
 * and cooperative batches; no worker-selected state, trust shortcut or verifier. */
const auditLedgerEffect = Effect.fnUntraced(function* (
  input: {
    readonly anchor: GenesisHash;
    readonly records: readonly Uint8Array[];
    readonly checkpoint: LedgerTip;
  },
  initial?: LedgerView
) {
  if (initial) yield* Effect.fromResult(requireLedgerContinuation(initial, initial));
  const anchor = yield* Effect.fromResult(
    Result.mapError(
      genesisHash(input.anchor.toBytes()),
      (error) => new LedgerError({ code: error.code })
    )
  );
  const head = yield* Effect.fromResult(
    Result.mapError(
      recordHash(input.checkpoint.head.toBytes()),
      (error) => new LedgerError({ code: error.code })
    )
  );
  const length = input.checkpoint.length,
    source = input.records;
  if (!Array.isArray(source) || source.length > 1_000_000)
    return yield* new LedgerError({ code: 'oversize' });
  const count = source.length;
  if (!Number.isSafeInteger(length) || length < 1 || length !== (initial?.length ?? 0) + count)
    return yield* new LedgerError({ code: 'checkpoint-mismatch' });
  const records: Uint8Array[] = [];
  let size = 0;
  for (let index = 0; index < count; index++) {
    const row = source[index];
    if (!(row instanceof Uint8Array) || row.length > 8192)
      return yield* new LedgerError({ code: 'oversize' });
    size += row.length;
    if (size > 64 * 1024 * 1024) return yield* new LedgerError({ code: 'oversize' });
    records.push(new Uint8Array(row));
  }
  if (source.length !== count) return yield* new LedgerError({ code: 'canonical' });
  let view: LedgerView | undefined = initial;
  for (let start = 0; start < count; start += 32) {
    yield* Effect.yieldNow;
    const batch = records.slice(start, start + 32);
    const known = view ? internalViewState(view) : undefined;
    const batchKeys = new Map<string, Uint8Array>();
    for (const bytes of batch) {
      const parsed = decodeRecord(bytes);
      if (Result.isFailure(parsed)) continue;
      const body = parsed.success.body;
      const signerId = keyId(body.signer.toBytes());
      if (body.type === 'genesis') {
        batchKeys.set(signerId, body.keyBundle.controlPublicKey);
      } else {
        const op = body.operation;
        if (op.type === 'admitMember') {
          batchKeys.set(
            keyId(deviceIdOf(op.request.keyBundle)),
            op.request.keyBundle.controlPublicKey
          );
        } else if (op.type === 'admitDevice') {
          batchKeys.set(keyId(deviceIdOf(op.keyBundle)), op.keyBundle.controlPublicKey);
        }
      }
      const controlKey =
        body.type === 'genesis'
          ? body.keyBundle.controlPublicKey
          : ((known && activeDevice(known, signerId)?.keyBundle.controlPublicKey) ??
            batchKeys.get(signerId));
      if (!controlKey) continue;
      yield* verifyComposite(
        controlKey,
        RECORD_SIGNATURE_CONTEXT,
        parsed.success.bodyBytes,
        parsed.success.signature.toBytes()
      ).pipe(Effect.catch(() => Effect.void));
    }
    const end = start + batch.length;
    const lastBody = end === count ? undefined : decodeRecordBody(batch[batch.length - 1]!);
    const point = {
      head: lastBody ? hashRecordBody(lastBody) : head,
      length: (initial?.length ?? 0) + end,
    };
    view = yield* Effect.fromResult(
      view
        ? extendLedger(view, batch, point)
        : verifyLedger({ anchor, records: batch, checkpoint: point })
    );
  }
  if (!view || !view.head.equals(head))
    return yield* new LedgerError({ code: 'checkpoint-mismatch' });
  return view;
});

/** Effect form of `verifyLedger` that verifies signatures cooperatively. */
export const verifyLedgerEffect = (input: {
  readonly anchor: GenesisHash;
  readonly records: readonly Uint8Array[];
  readonly checkpoint: LedgerTip;
}) => auditLedgerEffect(input);

/** Effect form of `extendLedger` that verifies signatures cooperatively. */
export const extendLedgerEffect = (
  view: LedgerView,
  records: readonly Uint8Array[],
  checkpoint: LedgerTip
) =>
  Effect.suspend(() =>
    internalViewState(view)
      ? auditLedgerEffect({ anchor: view.genesis, records, checkpoint }, view)
      : Effect.fail(new LedgerError({ code: 'unauthorized' }))
  );
