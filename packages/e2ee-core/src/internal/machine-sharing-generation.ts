import { HashMap, Option, Result } from 'effect';
import * as Bytes from './foundation/bytes';
import type { SigningPublicKey } from './foundation/bytes';
import { deviceIdOf } from './crypto/device-keys';
import { ContentError } from './foundation/errors';
import { keyId } from './foundation/identifiers';
import {
  decodeRecord,
  deviceByTransportKey,
  hashRecordBytes,
  hasVerifiedTip,
  requireLedgerContinuation,
  type LedgerView,
} from './ledger';
import { historicalDeviceIdentity, internalViewState } from './ledger/replay';
import type { MachineSharingBinding } from './machine-sharing';

/** Exact machine AdmitDevice original and its one-based verified ledger position. */
export interface MachineSharingAdmission {
  readonly record: Uint8Array;
  readonly length: number;
}
const brand = Symbol('VerifiedMachineSharingGeneration');
/** Genuine ledger-qualified machine incarnation. Generation is its initial admission's deviceId (hex32).
 * Atomic replacement retains the root; revoke/remove then readmission starts a different root. */
export interface VerifiedMachineSharingGeneration {
  readonly [brand]: true;
  readonly generation: string;
}
const generations = new WeakMap<
  VerifiedMachineSharingGeneration,
  {
    ledger: LedgerView;
    device: SigningPublicKey;
    binding: Omit<MachineSharingBinding, 'workspaceId'>;
  }
>();
const fail = (code: string) => Result.fail(new ContentError({ code }));
const map = <A, E>(value: Result.Result<A, E>) =>
  Result.mapError(value, () => new ContentError({ code: 'machine-generation-proof-unavailable' }));

/** Qualify the current machine's generation from the verified ledger state (`generationId`).
 * When `admissionChain` is also supplied, every original is verified against the ledger and
 * must root at the same generation. Never infers generation from a server hint. */
export function verifyMachineSharingGeneration(input: {
  readonly ledger: LedgerView;
  readonly machineId: string;
  readonly device: SigningPublicKey;
  readonly admissionChain?: readonly MachineSharingAdmission[];
}): Result.Result<VerifiedMachineSharingGeneration, ContentError> {
  return Result.gen(function* () {
    yield* map(requireLedgerContinuation(input.ledger, input.ledger));
    const state = input.ledger.inspectState();
    const current = deviceByTransportKey(state, input.device.toBytes());
    const internal = internalViewState(input.ledger);
    const historyRecord =
      current && internal
        ? Option.getOrUndefined(
            HashMap.get(internal.deviceHistory, keyId(current.deviceId.toBytes()))
          )
        : undefined;
    if (
      !current ||
      current.kind !== 'machine' ||
      current.machineId !== input.machineId ||
      !historyRecord?.generationId
    )
      return yield* fail('policy-generation-mismatch');
    const ownerMembershipId = keyId(current.membershipId.toBytes());
    const generation = keyId(historyRecord.generationId.toBytes());
    if (input.admissionChain !== undefined) {
      if (
        !Array.isArray(input.admissionChain) ||
        input.admissionChain.length < 1 ||
        input.admissionChain.length > 4096
      )
        return yield* fail('machine-generation-proof-unavailable');
      let previous: Bytes.DeviceId | undefined,
        chainGeneration = '',
        position = 0;
      for (const step of input.admissionChain) {
        if (!step || !Number.isSafeInteger(step.length) || step.length <= position)
          return yield* fail('machine-generation-proof-unavailable');
        const record = yield* map(decodeRecord(step.record));
        const included = yield* map(
          hasVerifiedTip(input.ledger, {
            head: hashRecordBytes(record.recordBytes),
            length: step.length,
          })
        );
        if (!included) return yield* fail('machine-generation-proof-unavailable');
        const body = record.body;
        if (
          body.type !== 'ordinary' ||
          body.operation.type !== 'admitDevice' ||
          body.operation.kind !== 'machine' ||
          body.operation.machineId !== input.machineId
        )
          return yield* fail('machine-generation-proof-unavailable');
        const author = yield* map(historicalDeviceIdentity(input.ledger, body.signer));
        if (keyId(author.memberInstance.toBytes()) !== ownerMembershipId)
          return yield* fail('policy-generation-mismatch');
        const operation = body.operation;
        if (previous ? !operation.replaces?.equals(previous) : operation.replaces !== null)
          return yield* fail('machine-generation-proof-unavailable');
        const admitted = Result.getOrThrow(Bytes.deviceId(deviceIdOf(operation.keyBundle)));
        if (!previous) chainGeneration = keyId(admitted.toBytes());
        previous = admitted;
        position = step.length;
      }
      if (!previous?.equals(current.deviceId) || chainGeneration !== generation)
        return yield* fail('policy-generation-mismatch');
    }
    const proof: VerifiedMachineSharingGeneration = Object.freeze({
      [brand]: true as const,
      generation,
    });
    generations.set(proof, {
      ledger: input.ledger,
      device: input.device,
      binding: {
        genesisHash: keyId(input.ledger.genesis.toBytes()),
        machineId: input.machineId,
        ownerMembershipId,
        generation,
      },
    });
    return proof;
  });
}

/** Internal current-binding check; evidence cannot survive revocation/readmission or substitute another generation. */
export function requireMachineSharingGeneration(
  ledger: LedgerView,
  binding: MachineSharingBinding,
  proof: VerifiedMachineSharingGeneration
): Result.Result<void, ContentError> {
  return Result.gen(function* () {
    const row = generations.get(proof);
    if (!row || Result.isFailure(requireLedgerContinuation(row.ledger, ledger)))
      return yield* fail('policy-generation-mismatch');
    const current = deviceByTransportKey(ledger.inspectState(), row.device.toBytes());
    if (
      !current ||
      current.kind !== 'machine' ||
      current.machineId !== binding.machineId ||
      keyId(current.membershipId.toBytes()) !== binding.ownerMembershipId ||
      row.binding.genesisHash !== binding.genesisHash ||
      row.binding.machineId !== binding.machineId ||
      row.binding.ownerMembershipId !== binding.ownerMembershipId ||
      row.binding.generation !== binding.generation
    )
      return yield* fail('policy-generation-mismatch');
    return undefined;
  });
}
