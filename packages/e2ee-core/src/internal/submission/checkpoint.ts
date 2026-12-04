import { Effect, Result } from 'effect';
import * as Bytes from '../foundation/bytes';
import type { DeviceKeySigner } from '../crypto/device-signer';
import { prepareLedgerCommand } from '../ledger/admission';
import { decodeRecord, isCheckpointPosition } from '../ledger/records';
import type { LedgerView } from '../ledger/replay';
import { signLedgerRecord } from '../ledger/signing';

/** Capabilities every new workspace declares at position 1 (formats-v1 §4.5; permission-ledger §4.5). */
export const INITIAL_CAPABILITIES: readonly number[] = Object.freeze([1, 2]);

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

/** The initial declaration is due when the ledger is only its genesis and declares nothing yet. */
const declarationDue = (view: LedgerView) =>
  view.length === 1 && view.inspectState().capabilities.length === 0;

/** Whether a writer at `view` must first append the initial declaration or a checkpoint. */
export const isWriterPrefixDue = (view: LedgerView) =>
  declarationDue(view) || isCheckpointPosition(view.length);

/**
 * Every writer's first step. When the next position is 1 and nothing is declared yet,
 * the creator (the only device then) signs `[9, [1, 2]]`, so capability 2 limits apply
 * from the start. When the next position is a checkpoint position (formats-v1 §4.7),
 * it signs that checkpoint. Each record goes to `settle`, which submits, waits for the
 * local feed to contain the outcome and acknowledges it; a `Conflict` there means
 * another writer appended it, which this adopts. Returns a view whose next position
 * needs neither, or fails with `stalled()` when the feed did not advance. Replay does
 * not require the declaration at position 1, and writing it grants no authority.
 */
export const appendDueCheckpoint = Effect.fnUntraced(function* <E>(
  current: () => Effect.Effect<LedgerView, E>,
  signer: DeviceKeySigner,
  settle: (record: Uint8Array) => Effect.Effect<void, E>,
  stalled: () => E
) {
  let view = yield* current();
  if (!isWriterPrefixDue(view)) return view;
  const deviceId = yield* Effect.fromResult(Bytes.deviceId(signer.deviceId));
  if (declarationDue(view)) {
    const declaration = prepareLedgerCommand(view, deviceId, {
      _tag: 'DeclareCapabilities',
      capabilities: INITIAL_CAPABILITIES,
    });
    // Only the creator can declare here; any other signer cannot write at position 1 either.
    if (Result.isSuccess(declaration)) {
      yield* settle(yield* signLedgerRecord(declaration.success, signer));
      view = yield* current();
      if (declarationDue(view)) return yield* Effect.fail(stalled());
    }
  }
  if (!isCheckpointPosition(view.length)) return view;
  const proposal = yield* Effect.fromResult(
    prepareLedgerCommand(view, deviceId, { _tag: 'Checkpoint' })
  );
  yield* settle(yield* signLedgerRecord(proposal, signer));
  const next = yield* current();
  if (isCheckpointPosition(next.length)) return yield* Effect.fail(stalled());
  return next;
});
