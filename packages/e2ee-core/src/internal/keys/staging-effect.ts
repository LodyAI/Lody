import { Effect } from 'effect';
import type { LedgerView } from '../ledger/replay-view';
import { verifyDeferredEnvelopeSignatures, type DeferredEnvelopeSignature } from './envelope';
import { checkEpochStagedGroup, type EpochStagedGroup } from './staging-core';

/**
 * `authenticateEpochStagedGroup` with the device signatures checked through
 * WebCrypto, each sender key imported once, and originals already verified in this
 * process not checked again. The same rules: nothing is accepted on a failed check.
 */
export const authenticateEpochStagedGroupEffect = (
  view: LedgerView,
  input: EpochStagedGroup,
  complete = false
) =>
  Effect.gen(function* () {
    const deferred: DeferredEnvelopeSignature[] = [];
    const result = yield* Effect.fromResult(checkEpochStagedGroup(view, input, complete, deferred));
    yield* verifyDeferredEnvelopeSignatures(deferred);
    return result;
  });
