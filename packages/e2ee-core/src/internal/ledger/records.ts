import { Result } from 'effect';
import { sha256 } from '@noble/hashes/sha2.js';
import * as Bytes from '../foundation/bytes';
import { decodeCbor, encodeCbor, type CborValue } from '../foundation/cbor';
import { deviceIdOf, deviceKeyBundle, type DeviceKeyBundle } from '../crypto/device-keys';
import { LedgerError, type LedgerErrorCode } from './errors';
import { decodeMachineId } from './machine-id';

/** Member role. */
export type Role = 'owner' | 'admin' | 'member' | 'guest';
/** Device kind: personal, machine or recovery. */
export type DeviceKind = 'personal' | 'machine' | 'recovery';
/** Tag 1 admission fields (formats-v1 §4.4); the evidence itself stays off the ledger. */
export interface MemberAdmission {
  readonly requestId: Bytes.RequestId;
  readonly userId: Bytes.UserId;
  readonly keyBundle: DeviceKeyBundle;
  readonly expiresAt: number | null;
  readonly possessionDigest: Bytes.PossessionDigest;
}
/** Unverified decoded ordinary operation. */
export type Operation =
  | {
      readonly type: 'abandonEpoch';
      readonly epoch: Bytes.EpochNumber;
      readonly commitment: Bytes.EpochCommitment;
      readonly baseEpoch: Bytes.EpochNumber;
      readonly previousEpochKey: Uint8Array;
    }
  | {
      readonly type: 'admitMember';
      readonly membershipId: Bytes.MembershipId;
      readonly request: MemberAdmission;
    }
  | {
      readonly type: 'setRole';
      readonly membershipId: Bytes.MembershipId;
      readonly role: Exclude<Role, 'owner'>;
    }
  | {
      readonly type: 'admitDevice';
      readonly kind: DeviceKind;
      readonly keyBundle: DeviceKeyBundle;
      readonly possessionDigest: Bytes.PossessionDigest;
      /** Machine binding; forbidden on other kinds. */
      readonly machineId?: string;
      /** Exact current machine device replaced atomically, or null for a first binding. */
      readonly replaces?: Bytes.DeviceId | null;
    }
  | { readonly type: 'revokeDevice'; readonly target: Bytes.DeviceId }
  | { readonly type: 'removeMember'; readonly membershipId: Bytes.MembershipId }
  | { readonly type: 'transferOwner'; readonly successorMembershipId: Bytes.MembershipId }
  | {
      readonly type: 'publishEpoch';
      readonly epoch: Bytes.EpochNumber;
      readonly commitment: Bytes.EpochCommitment;
      readonly previousEpochKey: Uint8Array;
    }
  | {
      readonly type: 'removeMemberAndPublishEpoch';
      readonly membershipId: Bytes.MembershipId;
      readonly epoch: Bytes.EpochNumber;
      readonly commitment: Bytes.EpochCommitment;
      readonly previousEpochKey: Uint8Array;
    }
  | {
      /** Monotonic protocol extension gate: later records may use these capabilities. */
      readonly type: 'declareCapabilities';
      /** Strictly ascending nonzero u32 capability codes, at most sixteen. */
      readonly capabilities: readonly number[];
    }
  | {
      /** Tag 12: exactly tag 5 then tag 7 at the same position. */
      readonly type: 'revokeDeviceAndPublishEpoch';
      readonly target: Bytes.DeviceId;
      readonly epoch: Bytes.EpochNumber;
      readonly commitment: Bytes.EpochCommitment;
      readonly previousEpochKey: Uint8Array;
    }
  | {
      /** Tag 13: commits to the authorization state after `parentPosition`. */
      readonly type: 'checkpoint';
      readonly parentPosition: number;
      readonly stateDigest: Bytes.StateDigest;
    }
  | {
      /** Tag 14: admits a cloud machine, or atomically rekeys the active one it `replaces`. */
      readonly type: 'admitCloudMachine';
      readonly keyBundle: DeviceKeyBundle;
      readonly possessionDigest: Bytes.PossessionDigest;
      readonly machineId: string;
      readonly replaces: Bytes.DeviceId | null;
    }
  | {
      /** Tag 15: retires an active cloud machine and advises rotation. */
      readonly type: 'revokeCloudMachine';
      readonly target: Bytes.DeviceId;
    }
  | {
      /** Tag 16: exactly tag 15 then tag 7 at the same position. */
      readonly type: 'revokeCloudMachineAndPublishEpoch';
      readonly target: Bytes.DeviceId;
      readonly epoch: Bytes.EpochNumber;
      readonly commitment: Bytes.EpochCommitment;
      readonly previousEpochKey: Uint8Array;
    };
/** Most capability codes one declaration may carry. */
export const MAX_DECLARED_CAPABILITIES = 16;
/** Genesis and ordinary bodies carry `recordVersion = 2` and suite 1 (formats-v1 §1.3). */
export const RECORD_VERSION = 2;
/** Checkpoints occupy exactly the positions 129·k, k ≥ 1 (formats-v1 §4.7). */
export const CHECKPOINT_INTERVAL = 129;
/** Whether a zero-based position must hold a checkpoint. */
export const isCheckpointPosition = (position: number) =>
  position > 0 && position % CHECKPOINT_INTERVAL === 0;
/** Capabilities the position-1 declaration of every ledger must include. */
export const INITIAL_CAPABILITIES: readonly number[] = Object.freeze([1, 2]);
/**
 * Fixed-position rules of an ordinary record: position 1 is a tag 9 declaring at least
 * capabilities 1 and 2, and positions 129·k hold exactly the tag 13 checkpoints.
 * Replay, unsigned-record authorization and therefore every host apply it alike.
 */
export const fixedPositionHolds = (position: number, operation: Operation): boolean =>
  isCheckpointPosition(position) === (operation.type === 'checkpoint') &&
  (position !== 1 ||
    (operation.type === 'declareCapabilities' &&
      INITIAL_CAPABILITIES.every((code) => operation.capabilities.includes(code))));
/** Unverified decoded record body (genesis or ordinary). */
export type RecordBody =
  | {
      readonly type: 'genesis';
      readonly suiteId: 1;
      /** deviceId derived from `keyBundle`; never stored in the body. */
      readonly signer: Bytes.DeviceId;
      readonly keyBundle: DeviceKeyBundle;
      readonly userId: Bytes.UserId;
      readonly membershipId: Bytes.MembershipId;
      readonly epochCommitment: Bytes.EpochCommitment;
    }
  | {
      readonly type: 'ordinary';
      readonly previousHash: Bytes.RecordHash;
      readonly signer: Bytes.DeviceId;
      readonly operation: Operation;
    };
/** Parsing alone conveys no signature or permission authority. */
export interface DecodedRecord {
  readonly body: RecordBody;
  readonly bodyBytes: Uint8Array;
  readonly signature: Bytes.ControlSignature;
  readonly recordBytes: Uint8Array;
}
export const fail = (code: LedgerErrorCode): Result.Result<never, LedgerError> =>
  Result.fail(new LedgerError({ code }));
const lift = <A>(result: Result.Result<A, { readonly code: LedgerErrorCode }>) =>
  Result.mapError(result, (error) => new LedgerError({ code: error.code }));
function array(
  value: CborValue,
  length?: number
): Result.Result<readonly CborValue[], LedgerError> {
  return Array.isArray(value) && (length === undefined || value.length === length)
    ? Result.succeed(value)
    : fail('canonical');
}
function uint(value: CborValue): Result.Result<number, LedgerError> {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? Result.succeed(value)
    : fail('canonical');
}
function packet(value: CborValue | undefined): Result.Result<Uint8Array, LedgerError> {
  return value instanceof Uint8Array && value.length === 72
    ? Result.succeed(new Uint8Array(value))
    : fail('invalid-operation');
}
function positiveEpoch(value: CborValue | undefined) {
  return Result.flatMap(lift(Bytes.epochNumber(value)), (epoch) =>
    epoch === 0 ? fail('invalid-operation') : Result.succeed(epoch)
  );
}
/** Parses the canonical 4-element KeyBundle array (formats-v1 §3.1) and validates it. */
export function parseKeyBundle(value: CborValue): Result.Result<DeviceKeyBundle, LedgerError> {
  return Result.gen(function* () {
    const p = yield* array(value, 4);
    if (!p.every((item) => item instanceof Uint8Array)) return yield* fail('canonical');
    return yield* lift(
      deviceKeyBundle({
        controlPublicKey: p[0],
        signingPublicKey: p[1],
        encryptionPublicKey: p[2],
        transportPublicKey: p[3],
      })
    );
  });
}
/** Canonical CBOR value of a key bundle. */
export const keyBundleCbor = (bundle: DeviceKeyBundle): CborValue => [
  bundle.controlPublicKey,
  bundle.signingPublicKey,
  bundle.encryptionPublicKey,
  bundle.transportPublicKey,
];
const kindOf = (value: CborValue | undefined): DeviceKind | null =>
  value === 0 ? 'personal' : value === 1 ? 'machine' : value === 2 ? 'recovery' : null;
/** Wire tag of a device kind. */
export const kindTag = (kind: DeviceKind) => (kind === 'personal' ? 0 : kind === 'machine' ? 1 : 2);
function parseOperation(value: CborValue): Result.Result<Operation, LedgerError> {
  return Result.gen(function* () {
    const p = yield* array(value);
    const tag = yield* uint(p[0]!);
    switch (tag) {
      case 1: {
        yield* array(p, 3);
        const r = yield* array(p[2]!, 5);
        return Object.freeze({
          type: 'admitMember',
          membershipId: yield* lift(Bytes.membershipId(p[1])),
          request: Object.freeze({
            requestId: yield* lift(Bytes.requestId(r[0])),
            userId: yield* lift(Bytes.userId(r[1])),
            keyBundle: yield* parseKeyBundle(r[2]!),
            expiresAt: r[3] === null ? null : yield* uint(r[3]!),
            possessionDigest: yield* lift(Bytes.possessionDigest(r[4])),
          }),
        });
      }
      // Tag 2 stays retired. Independent removal uses capability-gated tag 10.
      case 3: {
        yield* array(p, 3);
        const role = p[2] === 1 ? 'admin' : p[2] === 2 ? 'member' : p[2] === 3 ? 'guest' : null;
        if (role === null) return yield* fail('invalid-operation');
        return Object.freeze({
          type: 'setRole',
          membershipId: yield* lift(Bytes.membershipId(p[1])),
          role,
        });
      }
      case 4: {
        const kind = kindOf(p[1]);
        if (kind === null) return yield* fail('invalid-operation');
        yield* array(p, kind === 'machine' ? 6 : 4);
        const binding =
          kind === 'machine'
            ? {
                machineId: yield* decodeMachineId(p[4]),
                replaces: p[5] === null ? null : yield* lift(Bytes.deviceId(p[5])),
              }
            : {};
        return Object.freeze({
          type: 'admitDevice',
          kind,
          keyBundle: yield* parseKeyBundle(p[2]!),
          possessionDigest: yield* lift(Bytes.possessionDigest(p[3])),
          ...binding,
        });
      }
      case 5:
        yield* array(p, 2);
        return Object.freeze({ type: 'revokeDevice', target: yield* lift(Bytes.deviceId(p[1])) });
      case 6:
        yield* array(p, 2);
        return Object.freeze({
          type: 'transferOwner',
          successorMembershipId: yield* lift(Bytes.membershipId(p[1])),
        });
      case 7:
        yield* array(p, 4);
        return Object.freeze({
          type: 'publishEpoch',
          epoch: yield* positiveEpoch(p[1]),
          commitment: yield* lift(Bytes.epochCommitment(p[2])),
          previousEpochKey: yield* packet(p[3]),
        });
      case 8:
        yield* array(p, 5);
        return Object.freeze({
          type: 'removeMemberAndPublishEpoch',
          membershipId: yield* lift(Bytes.membershipId(p[1])),
          epoch: yield* positiveEpoch(p[2]),
          commitment: yield* lift(Bytes.epochCommitment(p[3])),
          previousEpochKey: yield* packet(p[4]),
        });
      case 9: {
        yield* array(p, 2);
        const codes = yield* array(p[1]!);
        if (codes.length < 1 || codes.length > MAX_DECLARED_CAPABILITIES)
          return yield* fail('invalid-operation');
        const capabilities: number[] = [];
        for (const code of codes) {
          const capability = yield* uint(code);
          if (
            capability < 1 ||
            capability > 0xffff_ffff ||
            capability <= (capabilities.at(-1) ?? 0)
          )
            return yield* fail('invalid-operation');
          capabilities.push(capability);
        }
        return Object.freeze({
          type: 'declareCapabilities',
          capabilities: Object.freeze(capabilities),
        });
      }
      case 10:
        yield* array(p, 2);
        return Object.freeze({
          type: 'removeMember',
          membershipId: yield* lift(Bytes.membershipId(p[1])),
        });
      case 11:
        yield* array(p, 5);
        return Object.freeze({
          type: 'abandonEpoch',
          epoch: yield* positiveEpoch(p[1]),
          commitment: yield* lift(Bytes.epochCommitment(p[2])),
          baseEpoch: yield* lift(Bytes.epochNumber(p[3])),
          previousEpochKey: yield* packet(p[4]),
        });
      case 12:
        yield* array(p, 5);
        return Object.freeze({
          type: 'revokeDeviceAndPublishEpoch',
          target: yield* lift(Bytes.deviceId(p[1])),
          epoch: yield* positiveEpoch(p[2]),
          commitment: yield* lift(Bytes.epochCommitment(p[3])),
          previousEpochKey: yield* packet(p[4]),
        });
      case 13:
        yield* array(p, 3);
        return Object.freeze({
          type: 'checkpoint',
          parentPosition: yield* uint(p[1]!),
          stateDigest: yield* lift(Bytes.stateDigest(p[2])),
        });
      case 14:
        yield* array(p, 5);
        return Object.freeze({
          type: 'admitCloudMachine',
          keyBundle: yield* parseKeyBundle(p[1]!),
          possessionDigest: yield* lift(Bytes.possessionDigest(p[2])),
          machineId: yield* decodeMachineId(p[3]),
          replaces: p[4] === null ? null : yield* lift(Bytes.deviceId(p[4])),
        });
      case 15:
        yield* array(p, 2);
        return Object.freeze({
          type: 'revokeCloudMachine',
          target: yield* lift(Bytes.deviceId(p[1])),
        });
      case 16:
        yield* array(p, 5);
        return Object.freeze({
          type: 'revokeCloudMachineAndPublishEpoch',
          target: yield* lift(Bytes.deviceId(p[1])),
          epoch: yield* positiveEpoch(p[2]),
          commitment: yield* lift(Bytes.epochCommitment(p[3])),
          previousEpochKey: yield* packet(p[4]),
        });
      default:
        return yield* fail('unknown-operation');
    }
  });
}
/** Parse one record into unverified inspection data (no signature or permission check). */
export function decodeRecord(input: unknown): Result.Result<DecodedRecord, LedgerError> {
  return Result.gen(function* () {
    const root = yield* array(yield* lift(decodeCbor(input)), 2);
    const p = yield* array(root[0]!);
    let body: RecordBody;
    if (typeof p[0] === 'number') {
      if (p[0] !== RECORD_VERSION || p[1] !== 1) return yield* fail('unknown-version');
      yield* array(p, 6);
      const keyBundle = yield* parseKeyBundle(p[2]!);
      body = Object.freeze({
        type: 'genesis',
        suiteId: 1 as const,
        signer: Result.getOrThrow(Bytes.deviceId(deviceIdOf(keyBundle))),
        keyBundle,
        userId: yield* lift(Bytes.userId(p[3])),
        membershipId: yield* lift(Bytes.membershipId(p[4])),
        epochCommitment: yield* lift(Bytes.epochCommitment(p[5])),
      });
    } else {
      yield* array(p, 3);
      body = Object.freeze({
        type: 'ordinary',
        previousHash: yield* lift(Bytes.recordHash(p[0])),
        signer: yield* lift(Bytes.deviceId(p[1])),
        operation: yield* parseOperation(p[2]!),
      });
    }
    return Object.freeze({
      body,
      bodyBytes: yield* lift(encodeCbor(p)),
      signature: yield* lift(Bytes.controlSignature(root[1])),
      recordBytes: yield* lift(encodeCbor(root)),
    });
  });
}
const encoder = new TextEncoder();
/** ASCII + NUL domain string `lody-e2ee/<name>\0`. */
export const domain = (name: string) => encoder.encode(`lody-e2ee/${name}\0`);
/** Composite control signature `ctx` for record bodies (formats-v1 §4.1). */
export const RECORD_SIGNATURE_CONTEXT = domain('sig/v2');
/** Record hash over the body bytes only: SHA-256("lody-e2ee/rec/v2\0" || bodyBytes). */
export const hashRecordBody = (bodyBytes: Uint8Array): Bytes.RecordHash =>
  Result.getOrThrow(
    Bytes.recordHash(sha256.create().update(domain('rec/v2')).update(bodyBytes).digest())
  );
/**
 * Record hash of original record bytes. The hash covers the body only, so the
 * signature never changes it; malformed bytes have no hash.
 */
export function hashRecordBytes(record: Uint8Array): Bytes.RecordHash {
  const decoded = decodeRecordBody(record);
  if (!decoded) throw new LedgerError({ code: 'canonical' });
  return hashRecordBody(decoded);
}
/**
 * Whether a decoded record is a self-service operation charged against the
 * membership quota: tag 4, tag 5 and tag 12 (which contains a tag 5).
 * Checkpoints and every other operation are exempt.
 */
export const isSelfServiceRecord = (decoded: DecodedRecord) =>
  decoded.body.type === 'ordinary' &&
  (decoded.body.operation.type === 'admitDevice' ||
    decoded.body.operation.type === 'revokeDevice' ||
    decoded.body.operation.type === 'revokeDeviceAndPublishEpoch');
/** Body bytes of a 2-element record without parsing its operation, or undefined. */
export function decodeRecordBody(record: Uint8Array): Uint8Array | undefined {
  const root = decodeCbor(record);
  if (Result.isFailure(root) || !Array.isArray(root.success) || root.success.length !== 2)
    return undefined;
  const body = encodeCbor(root.success[0]!);
  return Result.isSuccess(body) ? body.success : undefined;
}
/** Operations that publish the next epoch: tags 7, 8, 11, 12 and 16. */
export type EpochPublication = Extract<
  Operation,
  {
    type:
      | 'publishEpoch'
      | 'removeMemberAndPublishEpoch'
      | 'abandonEpoch'
      | 'revokeDeviceAndPublishEpoch'
      | 'revokeCloudMachineAndPublishEpoch';
  }
>;
/** Whether an operation publishes the next epoch (tags 7, 8, 11, 12 and 16). */
export const isEpochPublication = (operation: Operation): operation is EpochPublication =>
  operation.type === 'publishEpoch' ||
  operation.type === 'removeMemberAndPublishEpoch' ||
  operation.type === 'abandonEpoch' ||
  operation.type === 'revokeDeviceAndPublishEpoch' ||
  operation.type === 'revokeCloudMachineAndPublishEpoch';
