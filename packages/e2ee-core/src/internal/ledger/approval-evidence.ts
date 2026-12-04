import { Result } from 'effect';
import type * as Bytes from '../foundation/bytes';
import { keyId } from '../foundation/identifiers';
import type { NativeSignatureError } from '../foundation/signature';
import { LedgerError } from './errors';
import { MAX_EVIDENCE_BYTES } from '../foundation/cbor';
import { possessionDigestOf, verifyDeviceEvidence, verifyMemberEvidence } from './evidence';
import type { Operation } from './records';
import { deviceTransportKey, type LedgerView } from './replay';

/**
 * The full evidence check for an ordinary operation signed by `signer` on top of
 * `view`, shared by the approving device (before it signs) and the host (before
 * it appends): an admission (tag 1 or tag 4) needs the exact evidence whose
 * digest is its `possessionDigest`, signed by the admitted key bundle over the
 * operation's own fields, with tag 4 bound to the signer's membership; every
 * other operation carries none. `bad-proof` on any mismatch;
 * `native-unavailable` gives no verdict.
 */
export function verifyOperationEvidence(
  view: LedgerView,
  signer: Bytes.DeviceId,
  operation: Operation,
  evidence: Uint8Array | null
): Result.Result<void, LedgerError | NativeSignatureError> {
  return Result.gen(function* () {
    const proof = () => Result.fail(new LedgerError({ code: 'bad-proof' }));
    const digest =
      operation.type === 'admitMember'
        ? operation.request.possessionDigest
        : operation.type === 'admitDevice'
          ? operation.possessionDigest
          : undefined;
    if (!digest) return evidence === null ? undefined : yield* proof();
    if (!(evidence instanceof Uint8Array) || evidence.length > MAX_EVIDENCE_BYTES)
      return yield* proof();
    if (!possessionDigestOf(evidence).equals(digest)) return yield* proof();
    if (operation.type === 'admitMember')
      return yield* verifyMemberEvidence(evidence, { genesis: view.genesis, ...operation.request });
    if (operation.type !== 'admitDevice') return undefined;
    const transport = yield* deviceTransportKey(view, signer);
    const approving = view.inspectState().devices.get(keyId(transport.toBytes()));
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
