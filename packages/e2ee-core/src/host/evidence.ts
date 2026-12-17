import { Result } from 'effect';
import type { NativeSignatureError } from '../internal/foundation/signature';
import { verifyOperationEvidence } from '../internal/ledger/approval-evidence';
import { decodeRecord, LedgerError, type LedgerView } from '../internal/ledger';

/**
 * The host's evidence check for one append, against the genuine `view` the
 * record extends: an admission (tag 1, 4 or 14) must carry the exact evidence
 * whose digest is its `possessionDigest`, signed by the admitted key bundle
 * over the record's own fields (tag 4 binds the approving signer's membership);
 * any other record must carry none. `bad-proof` on any mismatch;
 * `native-unavailable` gives no verdict and must not be read as acceptance.
 *
 * Host order (formats-v1 §5): run this, then store the exact evidence in the
 * same transaction as the quota reservation (a refused append keeps none) and
 * retain it for the workspace's lifetime, and only then attempt the CAS append.
 *
 * @category Host rules
 */
export function verifyAppendEvidence(
  view: LedgerView,
  record: Uint8Array,
  evidence: Uint8Array | null
): Result.Result<void, LedgerError | NativeSignatureError> {
  return Result.flatMap(decodeRecord(record), (decoded) =>
    decoded.body.type === 'ordinary'
      ? verifyOperationEvidence(view, decoded.body.signer, decoded.body.operation, evidence)
      : evidence === null
        ? Result.void
        : Result.fail(new LedgerError({ code: 'bad-proof' }))
  );
}
