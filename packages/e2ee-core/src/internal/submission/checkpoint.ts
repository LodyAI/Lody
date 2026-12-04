import { Effect, Result } from 'effect';
import * as Bytes from '../foundation/bytes';
import type { DeviceKeySigner } from '../crypto/device-signer';
import { prepareLedgerCommand } from '../ledger/admission';
import { decodeRecord, isCheckpointPosition } from '../ledger/records';
import type { LedgerView } from '../ledger/replay';
import { signLedgerRecord } from '../ledger/signing';

/** Whether these exact record bytes are a tag 13 checkpoint, e.g. a writer's pending one to settle first. */
export const isCheckpointRecord = (record: Uint8Array) => {
  const decoded = decodeRecord(record);
  return (
    Result.isSuccess(decoded) &&
    decoded.success.body.type === 'ordinary' &&
    decoded.success.body.operation.type === 'checkpoint'
  );
};

/**
 * Every writer's first step (formats-v1 §4.7): when the next position of the
 * `current` view is a checkpoint position, sign that checkpoint and hand it to
 * `settle`, which submits, waits for the local feed to contain the outcome and
 * acknowledges it. A `Conflict` there means another writer appended the
 * checkpoint, which this adopts. Returns a view whose next position is not a
 * checkpoint position, or fails with `stalled()` when the feed did not advance.
 * Writing a checkpoint grants no authority.
 */
export const appendDueCheckpoint = Effect.fnUntraced(function* <E>(
  current: () => Effect.Effect<LedgerView, E>,
  signer: DeviceKeySigner,
  settle: (record: Uint8Array) => Effect.Effect<void, E>,
  stalled: () => E
) {
  const view = yield* current();
  if (!isCheckpointPosition(view.length)) return view;
  const deviceId = yield* Effect.fromResult(Bytes.deviceId(signer.deviceId));
  const proposal = yield* Effect.fromResult(
    prepareLedgerCommand(view, deviceId, { _tag: 'Checkpoint' })
  );
  yield* settle(yield* signLedgerRecord(proposal, signer));
  const next = yield* current();
  if (isCheckpointPosition(next.length)) return yield* Effect.fail(stalled());
  return next;
});
