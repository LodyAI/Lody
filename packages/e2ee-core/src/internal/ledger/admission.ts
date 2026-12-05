import { Effect, Result } from 'effect';
import * as Bytes from '../foundation/bytes';
import { encodeCbor, type CborValue } from '../foundation/cbor';
import { ContentError } from '../foundation/errors';
import type { DeviceKeyBundle } from '../crypto/device-keys';
import type { DeviceKeySigner } from '../crypto/device-signer';
import { commitEpochKey } from '../keys/history';
import {
  RECORD_SIGNATURE_CONTEXT,
  RECORD_VERSION,
  decodeRecord,
  hashRecordBody,
  keyBundleCbor,
  kindTag,
  type DeviceKind,
  type MemberAdmission,
  type Role,
} from './records';
import { LedgerError } from './errors';
import { signDeviceEvidence, signMemberEvidence } from './evidence';
import { encodeMachineId } from './machine-id';
import {
  authorizeAfterDuePrefix,
  checkpointDigestOfView,
  verifyLedger,
  requireLedgerContinuation,
  type LedgerView,
} from './replay';
import { prepareLedgerRecord } from './signing';
const invalid = () => Result.fail(new LedgerError({ code: 'canonical' }));
const lift = <A>(result: Result.Result<A, { readonly code: LedgerError['code'] }>) =>
  Result.mapError(result, (error) => new LedgerError({ code: error.code }));

/**
 * The joining device's tag 1 admission fields and the exact evidence bytes to
 * retain and submit with it (formats-v1 §5.2). Consent and possession only:
 * the admitting device still checks identity, expiry and current permission.
 */
export const prepareMemberJoin = Effect.fnUntraced(function* (input: {
  readonly genesis: Bytes.GenesisHash;
  readonly requestId: Bytes.RequestId;
  readonly userId: Bytes.UserId;
  readonly expiresAt: number | null;
  readonly signer: DeviceKeySigner;
}) {
  const genesis = yield* Effect.fromResult(lift(Bytes.genesisHash(input.genesis.toBytes())));
  const requestId = yield* Effect.fromResult(lift(Bytes.requestId(input.requestId.toBytes())));
  const userId = yield* Effect.fromResult(lift(Bytes.userId(input.userId.toBytes())));
  const signer = input.signer,
    expiresAt = input.expiresAt;
  const signed = yield* signMemberEvidence(signer, { genesis, requestId, userId, expiresAt });
  const request: MemberAdmission = Object.freeze({
    requestId,
    userId,
    keyBundle: signer.keyBundle,
    expiresAt,
    possessionDigest: signed.possessionDigest,
  });
  return Object.freeze({ request, evidence: signed.evidence });
});

/**
 * The joining device's tag 4 command and the exact evidence bytes to retain
 * and submit with it (formats-v1 §5.3). `membershipId` is the membership of
 * the approving device; the proof does not authorize the admission.
 */
export const prepareDeviceAdmission = Effect.fnUntraced(function* (input: {
  readonly genesis: Bytes.GenesisHash;
  readonly membershipId: Bytes.MembershipId;
  readonly kind: DeviceKind;
  readonly machineId?: string;
  readonly signer: DeviceKeySigner;
}) {
  const genesis = yield* Effect.fromResult(lift(Bytes.genesisHash(input.genesis.toBytes())));
  const targetMembershipId = yield* Effect.fromResult(
    lift(Bytes.membershipId(input.membershipId.toBytes()))
  );
  const kind = input.kind,
    machineId = input.machineId,
    signer = input.signer;
  if (kind !== 'personal' && kind !== 'machine' && kind !== 'recovery')
    return yield* new LedgerError({ code: 'canonical' });
  const signed = yield* signDeviceEvidence(signer, {
    genesis,
    targetMembershipId,
    kind,
    ...(kind === 'machine' ? { machineId } : {}),
  });
  const command = Object.freeze({
    _tag: 'AdmitDevice' as const,
    kind,
    keyBundle: signer.keyBundle,
    possessionDigest: signed.possessionDigest,
    ...(kind === 'machine' ? { machineId, replaces: null } : {}),
  });
  return Object.freeze({ command, evidence: signed.evidence });
});

/** Ordinary ledger intents; independent removal requires a prior capability 1 declaration. */
export type LedgerCommand =
  | {
      readonly _tag: 'AdmitMember';
      readonly membershipId: Bytes.MembershipId;
      readonly request: MemberAdmission;
    }
  | {
      readonly _tag: 'SetRole';
      readonly membershipId: Bytes.MembershipId;
      readonly role: Exclude<Role, 'owner'>;
    }
  | {
      readonly _tag: 'AdmitDevice';
      readonly kind: DeviceKind;
      readonly keyBundle: DeviceKeyBundle;
      readonly possessionDigest: Bytes.PossessionDigest;
      readonly machineId?: string;
      readonly replaces?: Bytes.DeviceId | null;
    }
  | {
      readonly _tag: 'RevokeDevice';
      readonly target: Bytes.DeviceId;
      /** Explicit acknowledgement that recovery credentials are now the only way back. Workflow-only; never encoded. */
      readonly confirmedRecoveryOnly?: boolean;
    }
  | { readonly _tag: 'RemoveMember'; readonly membershipId: Bytes.MembershipId }
  | { readonly _tag: 'DeclareCapabilities'; readonly capabilities: readonly number[] }
  | { readonly _tag: 'TransferOwner'; readonly successorMembershipId: Bytes.MembershipId }
  /** Tag 13 at the next position; its state digest is computed from the view. */
  | { readonly _tag: 'Checkpoint' }
  /** Tag 14: a cloud machine's admission, or its atomic in-place rekey of `replaces`. */
  | {
      readonly _tag: 'AdmitCloudMachine';
      readonly keyBundle: DeviceKeyBundle;
      readonly possessionDigest: Bytes.PossessionDigest;
      readonly machineId: string;
      readonly replaces: Bytes.DeviceId | null;
    }
  /** Tag 15: retires an active cloud machine. Tag 16 is signed by the epoch publisher. */
  | { readonly _tag: 'RevokeCloudMachine'; readonly target: Bytes.DeviceId };
function operation(
  view: LedgerView,
  command: LedgerCommand
): Result.Result<CborValue, LedgerError> {
  switch (command._tag) {
    case 'AdmitMember': {
      const r = command.request;
      if (r.expiresAt !== null && (!Number.isSafeInteger(r.expiresAt) || r.expiresAt < 0))
        return invalid();
      return Result.succeed([
        1,
        command.membershipId.toBytes(),
        [
          r.requestId.toBytes(),
          r.userId.toBytes(),
          keyBundleCbor(r.keyBundle),
          r.expiresAt,
          r.possessionDigest.toBytes(),
        ],
      ]);
    }
    case 'SetRole':
      return command.role === 'admin' || command.role === 'member' || command.role === 'guest'
        ? Result.succeed([
            3,
            command.membershipId.toBytes(),
            command.role === 'admin' ? 1 : command.role === 'member' ? 2 : 3,
          ])
        : invalid();
    case 'AdmitDevice':
      return Result.gen(function* () {
        if (
          command.kind !== 'personal' &&
          command.kind !== 'machine' &&
          command.kind !== 'recovery'
        )
          return yield* invalid();
        if (
          command.kind !== 'machine' &&
          (command.machineId !== undefined || command.replaces !== undefined)
        )
          return yield* invalid();
        const binding =
          command.kind === 'machine'
            ? [yield* encodeMachineId(command.machineId), command.replaces?.toBytes() ?? null]
            : [];
        return [
          4,
          kindTag(command.kind),
          keyBundleCbor(command.keyBundle),
          command.possessionDigest.toBytes(),
          ...binding,
        ];
      });
    case 'RemoveMember':
      return Result.succeed([10, command.membershipId.toBytes()]);
    case 'DeclareCapabilities':
      return Result.succeed([9, [...command.capabilities]]);
    case 'RevokeDevice':
      return Result.succeed([5, command.target.toBytes()]);
    case 'TransferOwner':
      return Result.succeed([6, command.successorMembershipId.toBytes()]);
    case 'AdmitCloudMachine':
      return Result.map(encodeMachineId(command.machineId), (machineId) => [
        14,
        keyBundleCbor(command.keyBundle),
        command.possessionDigest.toBytes(),
        machineId,
        command.replaces?.toBytes() ?? null,
      ]);
    case 'RevokeCloudMachine':
      return Result.succeed([15, command.target.toBytes()]);
    case 'Checkpoint':
      return Result.map(checkpointDigestOfView(view), (digest) => [
        13,
        view.length - 1,
        digest.toBytes(),
      ]);
    default:
      return Result.fail(new LedgerError({ code: 'unknown-operation' }));
  }
}
/** Pure proposal creation uses the existing genuine-view/proof/permission gate before signing. */
export function prepareLedgerCommand(
  view: LedgerView,
  signer: Bytes.DeviceId,
  command: LedgerCommand
) {
  return Result.gen(function* () {
    yield* requireLedgerContinuation(view, view);
    const op = yield* operation(view, command);
    const deviceId = yield* lift(Bytes.deviceId(signer.toBytes()));
    const body = yield* lift(encodeCbor([view.head.toBytes(), deviceId.toBytes(), op]));
    return yield* prepareLedgerRecord(view, body);
  });
}
/**
 * Checks, without signing, whether `signer` may issue `command` once the writer prefix
 * due at `view` is appended. Read-only eligibility only: actual signing goes through
 * `signWriterPrefix`/`appendDuePrefix` first, then {@link prepareLedgerCommand}.
 */
export function checkLedgerCommand(
  view: LedgerView,
  signer: Bytes.DeviceId,
  command: LedgerCommand
): Result.Result<void, LedgerError> {
  return Result.gen(function* () {
    yield* requireLedgerContinuation(view, view);
    const op = yield* operation(view, command);
    const deviceId = yield* lift(Bytes.deviceId(signer.toBytes()));
    const unsigned = yield* lift(
      encodeCbor([[view.head.toBytes(), deviceId.toBytes(), op], new Uint8Array(3405)])
    );
    const decoded = yield* decodeRecord(unsigned);
    if (decoded.body.type !== 'ordinary')
      return yield* Result.fail(new LedgerError({ code: 'genesis-mismatch' }));
    return yield* authorizeAfterDuePrefix(view, decoded.body);
  });
}
/**
 * Produces a signed genesis record (formats-v1 §4.2). The caller retains the
 * initial key and the signer's seeds durably before publication. No identity
 * generation, backup, publication, endpoint trust or key storage is implied.
 * The first writer (the creator, the only device then) appends `[9, [1, 2]]` at
 * position 1 through `appendDueCheckpoint` (formats-v1 §4.5).
 */
export const signGenesisRecord = Effect.fnUntraced(function* (input: {
  readonly userId: Bytes.UserId;
  readonly membershipId: Bytes.MembershipId;
  readonly initialKey: Bytes.EpochKey;
  readonly signer: DeviceKeySigner;
}) {
  const userId = yield* Effect.fromResult(lift(Bytes.userId(input.userId.toBytes())));
  const membership = yield* Effect.fromResult(
    lift(Bytes.membershipId(input.membershipId.toBytes()))
  );
  // Epoch-zero commitment deliberately omits genesis, avoiding circular record-hash input.
  const commitment = yield* Effect.fromResult(
    Result.mapError(
      commitEpochKey(Result.getOrThrow(Bytes.genesisHash(new Uint8Array(32))), 0, input.initialKey),
      () => new ContentError({ code: 'invalid-initial-key' })
    )
  );
  const body: CborValue = [
    RECORD_VERSION,
    1,
    keyBundleCbor(input.signer.keyBundle),
    userId.toBytes(),
    membership.toBytes(),
    commitment.toBytes(),
  ];
  const bodyBytes = yield* Effect.fromResult(lift(encodeCbor(body)));
  const signature = yield* input.signer.signControl(RECORD_SIGNATURE_CONTEXT, bodyBytes);
  const record = yield* Effect.fromResult(lift(encodeCbor([body, signature])));
  const head = hashRecordBody(bodyBytes),
    genesis = yield* Effect.fromResult(lift(Bytes.genesisHash(head.toBytes())));
  yield* Effect.fromResult(
    verifyLedger({ anchor: genesis, records: [record], checkpoint: { head, length: 1 } })
  );
  return Object.freeze({ genesis, record });
});
