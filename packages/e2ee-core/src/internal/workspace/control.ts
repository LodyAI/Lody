import { Context, Effect, Layer, Result, Schema, Semaphore } from 'effect';
import * as Bytes from '../foundation/bytes';
import { deviceKeyBundle } from '../crypto/device-keys';
import { prepareLedgerCommand, type LedgerCommand } from '../ledger/admission';
import { signLedgerRecord } from '../ledger/signing';
import { appendDueCheckpoint, isWriterPrefixDue } from '../submission/checkpoint';
import { verifyOperationEvidence } from '../ledger/approval-evidence';
import { decodeRecord, hasVerifiedTip, type LedgerView } from '../ledger';
import { makeCloseGuard, own, ownIdentity } from '../lifecycle';
import { LedgerSubmission } from '../submission';
import { LedgerSync, type SubmissionResult } from '../../services/ledger';
import { DeviceIdentity } from '../../services/workspace';

/**
 * A workspace ledger command was refused.
 *
 * - `pending`: a submission is in flight or unacknowledged; resume or
 *   acknowledge it first (no new record is signed meanwhile).
 * - `feed-not-persisted`: the local feed does not yet contain the checkpoint
 *   the submission observed, so acknowledging could lose the result.
 * - `invalid-command`: the command or original record is malformed or not
 *   signed by this device.
 * - `owner-personal-device-required`: the successor must initialize a personal device.
 * - `recovery-only-confirmation-required`: removing the last personal device needs
 *   explicit acknowledgement of recovery-credential dependence.
 *
 * @category Errors
 */
export class WorkspaceControlError extends Schema.TaggedError<WorkspaceControlError>()(
  'WorkspaceControlError',
  {
    reason: Schema.Literals([
      'pending',
      'closed',
      'feed-not-persisted',
      'invalid-command',
      'owner-personal-device-required',
      'recovery-only-confirmation-required',
    ]),
  }
) {}
const fail = (reason: WorkspaceControlError['reason']) => new WorkspaceControlError({ reason });

function captureCommand(command: LedgerCommand) {
  return Result.gen(function* () {
    switch (command._tag) {
      case 'AdmitMember': {
        const r = command.request;
        return Object.freeze({
          _tag: command._tag,
          membershipId: yield* Bytes.membershipId(command.membershipId.toBytes()),
          request: Object.freeze({
            requestId: yield* Bytes.requestId(r.requestId.toBytes()),
            userId: yield* Bytes.userId(r.userId.toBytes()),
            keyBundle: yield* deviceKeyBundle(r.keyBundle),
            expiresAt: r.expiresAt,
            possessionDigest: yield* Bytes.possessionDigest(r.possessionDigest.toBytes()),
          }),
        });
      }
      case 'AdmitDevice':
        return Object.freeze({
          _tag: command._tag,
          kind: command.kind,
          keyBundle: yield* deviceKeyBundle(command.keyBundle),
          possessionDigest: yield* Bytes.possessionDigest(command.possessionDigest.toBytes()),
          ...(command.machineId !== undefined ? { machineId: command.machineId } : {}),
          ...(command.replaces !== undefined
            ? {
                replaces:
                  command.replaces === null
                    ? null
                    : yield* Bytes.deviceId(command.replaces.toBytes()),
              }
            : {}),
        });
      case 'DeclareCapabilities':
        return Object.freeze({
          _tag: command._tag,
          capabilities: Object.freeze([...command.capabilities]),
        });
      case 'RemoveMember':
        return Object.freeze({
          _tag: command._tag,
          membershipId: yield* Bytes.membershipId(command.membershipId.toBytes()),
        });
      case 'SetRole':
        return Object.freeze({
          _tag: command._tag,
          role: command.role,
          membershipId: yield* Bytes.membershipId(command.membershipId.toBytes()),
        });
      case 'RevokeDevice':
        return Object.freeze({
          _tag: command._tag,
          target: yield* Bytes.deviceId(command.target.toBytes()),
          confirmedRecoveryOnly: command.confirmedRecoveryOnly === true,
        });
      case 'TransferOwner':
        return Object.freeze({
          _tag: command._tag,
          successorMembershipId: yield* Bytes.membershipId(command.successorMembershipId.toBytes()),
        });
      case 'Checkpoint':
        return Object.freeze({ _tag: command._tag });
      case 'AdmitCloudMachine':
        return Object.freeze({
          _tag: command._tag,
          keyBundle: yield* deviceKeyBundle(command.keyBundle),
          possessionDigest: yield* Bytes.possessionDigest(command.possessionDigest.toBytes()),
          machineId: command.machineId,
          replaces:
            command.replaces === null ? null : yield* Bytes.deviceId(command.replaces.toBytes()),
        });
      case 'RevokeCloudMachine':
        return Object.freeze({
          _tag: command._tag,
          target: yield* Bytes.deviceId(command.target.toBytes()),
        });
    }
    return yield* Result.fail(fail('invalid-command'));
  });
}

/**
 * Sign and submit ordinary ledger commands (admit member or device, set role,
 * revoke device, transfer owner) for this device, one at a time.
 *
 * Each command is prepared against a freshly refreshed genuine view and signed
 * once; the original is submitted through {@link LedgerSubmission}. When the
 * next position is 1 or a checkpoint position, the `[9, [1, 2]]` declaration or the
 * checkpoint is appended (or another writer's adopted) and acknowledged first. A pending or
 * unacknowledged submission blocks all new signing. Results are acknowledged
 * only after the local feed contains the checkpoint the submission observed.
 * No automatic rebase or re-sign: a conflict needs a fresh user intent.
 *
 * @category Workflows
 */
export class WorkspaceControl extends Context.Service<
  WorkspaceControl,
  {
    /** Read the local feed through LedgerSync without network work; source-specific failures propagate. */
    current(): Effect.Effect<Effect.Success<ReturnType<LedgerSync['Service']['current']>>, unknown>;
    /** Refresh the verified feed through LedgerSync; source-specific failures propagate without authorizing a command. */
    refresh(): Effect.Effect<Effect.Success<ReturnType<LedgerSync['Service']['refresh']>>, unknown>;
    /** Prepare and sign once against a refreshed view, then submit; pending or unacknowledged work blocks new signing. */
    execute(
      command: LedgerCommand,
      /** Exact possession evidence for AdmitMember/AdmitDevice; null or absent otherwise. */
      evidence?: Uint8Array | null
    ): Effect.Effect<SubmissionResult, unknown>;
    /** Submit the exact caller-supplied signed record (with an admission's evidence); conflicts never trigger rebase or re-signing. */
    executeOriginal(
      record: Uint8Array,
      evidence?: Uint8Array | null
    ): Effect.Effect<SubmissionResult, unknown>;
    /**
     * Append and acknowledge whatever must precede any new record (the position-1
     * declaration or a due checkpoint), then return the refreshed view. Hosts that
     * sign through their own submission path call this before preparing a command.
     */
    appendDuePrefix(): Effect.Effect<LedgerView, unknown>;
    /** Resume the journaled original, or return null; never signs a replacement for an uncertain outcome. */
    resume(): Effect.Effect<SubmissionResult | null, unknown>;
    /** Consume only after the local feed durably contains the observed submission checkpoint; otherwise fail feed-not-persisted. */
    acknowledge(result: SubmissionResult): Effect.Effect<void, unknown>;
  }
>()('@lody/e2ee-core/WorkspaceControl') {
  /** Requires `DeviceIdentity`, `LedgerSubmission` and {@link LedgerSync}. */
  static readonly layer = Layer.effect(
    WorkspaceControl,
    Effect.gen(function* () {
      const ledgerSigner = ownIdentity(yield* DeviceIdentity).ledgerSigner;
      const deviceId = Result.getOrThrow(Bytes.deviceId(ledgerSigner.deviceId));
      const submission = own(yield* LedgerSubmission);
      const sync = own(yield* LedgerSync);
      const serial = yield* Semaphore.make(1);
      const gate = yield* makeCloseGuard(() => fail('closed'));
      const refresh = () => gate.run(sync.refresh());
      const noPending = Effect.fnUntraced(function* () {
        yield* gate.guard;
        if ((yield* submission.pending()).record) return yield* fail('pending');
        return undefined;
      });
      const settleCheckpoint = Effect.fnUntraced(function* (record: Uint8Array) {
        yield* gate.guard;
        const result = yield* submission.submit(record, null);
        const current = yield* refresh();
        const entry = yield* submission.pending();
        if (
          !entry.checkpoint ||
          !(yield* Effect.fromResult(hasVerifiedTip(current.view, entry.checkpoint)))
        )
          return yield* fail('feed-not-persisted');
        yield* submission.acknowledge(result);
      });
      return WorkspaceControl.of({
        current: Effect.fn('@lody/e2ee-core/WorkspaceControl.current')(function* () {
          return yield* sync.current();
        }),
        refresh: Effect.fn('@lody/e2ee-core/WorkspaceControl.refresh')(function* () {
          return yield* serial.withPermit(refresh());
        }),
        executeOriginal: Effect.fn('@lody/e2ee-core/WorkspaceControl.executeOriginal')(function* (
          source,
          evidence = null
        ) {
          const parsed = yield* Effect.fromResult(decodeRecord(new Uint8Array(source)));
          return yield* serial.withPermit(
            Effect.gen(function* () {
              yield* noPending();
              if (parsed.body.type !== 'ordinary' || !parsed.body.signer.equals(deviceId))
                return yield* fail('invalid-command');
              const current = yield* refresh();
              yield* Effect.fromResult(
                verifyOperationEvidence(current.view, deviceId, parsed.body.operation, evidence)
              );
              const result = yield* submission.submit(parsed.recordBytes, evidence);
              yield* refresh();
              return result;
            })
          );
        }),
        appendDuePrefix: Effect.fn('@lody/e2ee-core/WorkspaceControl.appendDuePrefix')(
          function* () {
            return yield* serial.withPermit(
              Effect.gen(function* () {
                const current = (yield* refresh()).view;
                if (!isWriterPrefixDue(current)) return current;
                yield* noPending();
                return yield* appendDueCheckpoint(
                  () => refresh().pipe(Effect.map((current) => current.view)),
                  ledgerSigner,
                  settleCheckpoint,
                  () => fail('feed-not-persisted')
                );
              })
            );
          }
        ),
        execute: Effect.fn('@lody/e2ee-core/WorkspaceControl.execute')(function* (
          command,
          evidence = null
        ) {
          const owned = yield* Effect.fromResult(captureCommand(command));
          return yield* serial.withPermit(
            Effect.gen(function* () {
              // A retained pending or unacknowledged result forbids all new signing.
              yield* noPending();
              const view = yield* appendDueCheckpoint(
                () => refresh().pipe(Effect.map((current) => current.view)),
                ledgerSigner,
                settleCheckpoint,
                () => fail('feed-not-persisted')
              );
              const state = view.inspectState();
              if (
                owned._tag === 'TransferOwner' &&
                ![...state.devices.values()].some(
                  (device) =>
                    device.kind === 'personal' &&
                    device.membershipId.equals(owned.successorMembershipId)
                )
              )
                return yield* fail('owner-personal-device-required');
              const proposal = yield* Effect.fromResult(
                prepareLedgerCommand(view, deviceId, owned)
              );
              if (owned._tag === 'RevokeDevice') {
                const target = [...state.devices.values()].find((device) =>
                  device.deviceId.equals(owned.target)
                );
                if (
                  target?.kind === 'personal' &&
                  !owned.confirmedRecoveryOnly &&
                  ![...state.devices.values()].some(
                    (device) =>
                      device.kind === 'personal' &&
                      device.membershipId.equals(target.membershipId) &&
                      !device.deviceId.equals(owned.target)
                  )
                )
                  return yield* fail('recovery-only-confirmation-required');
              }
              yield* Effect.fromResult(
                verifyOperationEvidence(
                  view,
                  deviceId,
                  owned._tag === 'AdmitMember'
                    ? {
                        type: 'admitMember',
                        membershipId: owned.membershipId,
                        request: owned.request,
                      }
                    : owned._tag === 'AdmitDevice'
                      ? {
                          type: 'admitDevice',
                          kind: owned.kind,
                          keyBundle: owned.keyBundle,
                          possessionDigest: owned.possessionDigest,
                          ...('machineId' in owned ? { machineId: owned.machineId } : {}),
                        }
                      : owned._tag === 'AdmitCloudMachine'
                        ? {
                            type: 'admitCloudMachine',
                            keyBundle: owned.keyBundle,
                            possessionDigest: owned.possessionDigest,
                            machineId: owned.machineId,
                            replaces: owned.replaces,
                          }
                        : { type: 'declareCapabilities', capabilities: [] },
                  evidence
                )
              );
              const record = yield* signLedgerRecord(proposal, ledgerSigner);
              yield* gate.guard;
              const result = yield* submission.submit(record, evidence);
              yield* refresh();
              return result;
            })
          );
        }),
        resume: Effect.fn('@lody/e2ee-core/WorkspaceControl.resume')(function* () {
          return yield* serial.withPermit(
            Effect.gen(function* () {
              yield* gate.guard;
              const result = yield* submission.resume();
              if (result) yield* refresh();
              return result;
            })
          );
        }),
        acknowledge: Effect.fn('@lody/e2ee-core/WorkspaceControl.acknowledge')(function* (result) {
          return yield* serial.withPermit(
            Effect.gen(function* () {
              yield* gate.guard;
              const entry = yield* submission.pending();
              const current = yield* sync.current();
              if (
                !entry.checkpoint ||
                !(yield* Effect.fromResult(hasVerifiedTip(current.view, entry.checkpoint)))
              )
                return yield* fail('feed-not-persisted');
              return yield* submission.acknowledge(result);
            })
          );
        }),
      });
    })
  );
}
