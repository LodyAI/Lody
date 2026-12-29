import { Effect, Result } from 'effect';
import * as Bytes from '../foundation/bytes';
import type { DeviceKeySigner } from '../crypto/device-signer';
import { prepareLedgerCommand } from '../ledger/admission';
import { decodeRecord, INITIAL_CAPABILITIES, isCheckpointPosition } from '../ledger/records';
import type { LedgerView } from '../ledger/replay';
import { signLedgerRecord } from '../ledger/signing';

const operationOf = (record: Uint8Array) => {
  const decoded = decodeRecord(record);
  return Result.isSuccess(decoded) && decoded.success.body.type === 'ordinary'
    ? decoded.success.body.operation
    : undefined;
};

/** Whether these exact record bytes are a tag 13 checkpoint, e.g. a writer's pending one to settle first. */
export const isCheckpointRecord = (record: Uint8Array) =>
  operationOf(record)?.type === 'checkpoint';

/**
 * Whether these exact record bytes are one a writer appends before its own record:
 * a due checkpoint or the initial capability declaration. A pending one is settled
 * first, and a `Conflict` on one is adopted.
 */
export const isWriterPrefixRecord = (record: Uint8Array) => {
  const operation = operationOf(record);
  return operation?.type === 'checkpoint' || operation?.type === 'declareCapabilities';
};

/** Position 1 of every ledger is the `[9, [1, 2]]` declaration (formats-v1 §4.5). */
const declarationDue = (view: LedgerView) => view.length === 1;

/** Whether a writer at `view` must first append the initial declaration or a checkpoint. */
export const isWriterPrefixDue = (view: LedgerView) =>
  declarationDue(view) || isCheckpointPosition(view.length);

/**
 * The record every writer must append before its own at `view`, signed by `signer`:
 * the `[9, [1, 2]]` declaration when the next position is 1 (only the creator can sign
 * it then), the tag 13 checkpoint at positions 129·k, or `null` when nothing is due.
 * Hosts that sign through their own submission path append this first, then re-read
 * the ledger; it grants no authority.
 */
export const signWriterPrefix = Effect.fnUntraced(function* (
  view: LedgerView,
  signer: DeviceKeySigner
) {
  if (!isWriterPrefixDue(view)) return null;
  const deviceId = yield* Effect.fromResult(Bytes.deviceId(signer.deviceId));
  const proposal = yield* Effect.fromResult(
    prepareLedgerCommand(
      view,
      deviceId,
      declarationDue(view)
        ? { _tag: 'DeclareCapabilities', capabilities: INITIAL_CAPABILITIES }
        : { _tag: 'Checkpoint' }
    )
  );
  return yield* signLedgerRecord(proposal, signer);
});

/**
 * Every writer's first step: while `signWriterPrefix` has a record due, hand it to
 * `settle`, which submits, waits for the local feed to contain the outcome and
 * acknowledges it; a `Conflict` there means another writer appended it, which this
 * adopts. Returns a view whose next position needs nothing, or fails with `stalled()`
 * when the feed did not advance.
 */
export const appendDueCheckpoint = Effect.fnUntraced(function* <E>(
  current: () => Effect.Effect<LedgerView, E>,
  signer: DeviceKeySigner,
  settle: (record: Uint8Array) => Effect.Effect<void, E>,
  stalled: () => E
) {
  let view = yield* current();
  for (let step = 0; step < 2; step++) {
    const record = yield* signWriterPrefix(view, signer);
    if (!record) return view;
    const before = view.length;
    yield* settle(record);
    view = yield* current();
    if (view.length <= before) return yield* Effect.fail(stalled());
  }
  return isWriterPrefixDue(view) ? yield* Effect.fail(stalled()) : view;
});
