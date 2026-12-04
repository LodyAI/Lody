import { Result } from 'effect';
import { keyId } from '../internal/foundation/identifiers';
import type { NativeSignatureError } from '../internal/foundation/signature';
import {
  checkAdmissionEvidence,
  decodeRecord,
  deviceTransportKey,
  LedgerError,
  verifyDeviceEvidence,
  verifyMemberEvidence,
  type LedgerView,
} from '../internal/ledger';

/**
 * The host's evidence check for one append, against the genuine `view` the
 * record extends: an admission (tag 1 or tag 4) must carry the exact evidence
 * whose digest is its `possessionDigest`, signed by the admitted key bundle
 * over the record's own fields (tag 4 binds the approving signer's membership);
 * any other record must carry none. `bad-proof` on any mismatch;
 * `native-unavailable` gives no verdict and must not be read as acceptance.
 *
 * Host order (formats-v1 §5): run this, then durably store the exact evidence
 * for the workspace's lifetime, and only then attempt the CAS append.
 *
 * @category Host rules
 */
export function verifyAppendEvidence(
  view: LedgerView,
  record: Uint8Array,
  evidence: Uint8Array | null
): Result.Result<void, LedgerError | NativeSignatureError> {
  return Result.gen(function* () {
    yield* checkAdmissionEvidence(record, evidence);
    const decoded = yield* decodeRecord(record);
    if (decoded.body.type !== 'ordinary' || evidence === null) return undefined;
    const operation = decoded.body.operation;
    if (operation.type === 'admitMember')
      return yield* verifyMemberEvidence(evidence, {
        genesis: view.genesis,
        ...operation.request,
      });
    if (operation.type !== 'admitDevice') return undefined;
    const signer = yield* deviceTransportKey(view, decoded.body.signer);
    const approving = view.inspectState().devices.get(keyId(signer.toBytes()));
    if (!approving) return yield* Result.fail(new LedgerError({ code: 'unauthorized' }));
    return yield* verifyDeviceEvidence(evidence, {
      genesis: view.genesis,
      targetMembershipId: approving.membershipId,
      kind: operation.kind,
      keyBundle: operation.keyBundle,
      possessionDigest: operation.possessionDigest,
      ...(operation.machineId === undefined ? {} : { machineId: operation.machineId }),
    });
  });
}
