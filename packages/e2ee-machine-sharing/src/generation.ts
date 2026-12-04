import { Effect, Result } from 'effect';
import { hex as bytesHex } from './hex';
import {
  deviceIdOf,
  decodeRecord,
  verifyLedgerEffect,
  verifyMachineSharingGeneration,
  type LedgerView,
  type MachineSharingAdmission,
  type Bytes,
} from '@lody/e2ee-core/protocol';

/** Local originals select the candidate replacement chain. Core authenticates every
 * position and link; neither remote generation metadata nor this selection grants authority. */
export const machineSharingGenerationFromHistory = Effect.fnUntraced(function* (input: {
  ledger: LedgerView;
  machineId: string;
  device: Bytes.SigningPublicKey;
  originals: readonly MachineSharingAdmission[];
}) {
  // Records name machines by deviceId; `device` is the current transport key (phase 4 moves it).
  const admissions = new Map<string, { step: MachineSharingAdmission; replaces: string | null }>();
  for (const step of input.originals) {
    const decoded = yield* Effect.fromResult(decodeRecord(step.record));
    const body = decoded.body;
    if (
      body.type === 'ordinary' &&
      body.operation.type === 'admitDevice' &&
      body.operation.kind === 'machine' &&
      body.operation.machineId === input.machineId
    ) {
      admissions.set(bytesHex(deviceIdOf(body.operation.keyBundle)), {
        step,
        replaces: body.operation.replaces ? bytesHex(body.operation.replaces.toBytes()) : null,
      });
    }
  }
  const admissionChain: MachineSharingAdmission[] = [];
  const current = input.ledger.inspectState().devices.get(bytesHex(input.device.toBytes()));
  let device: string | null = current ? bytesHex(current.deviceId.toBytes()) : null;
  while (device !== null && admissionChain.length <= 4096) {
    const admission = admissions.get(device);
    if (!admission) break;
    admissionChain.unshift(admission.step);
    device = admission.replaces;
  }
  const candidate = { ...input, admissionChain };
  const checked = verifyMachineSharingGeneration(candidate);
  if (Result.isSuccess(checked)) return checked.success;
  // Compaction may omit checkpoints. Replaying retained local originals at the
  // same authenticated endpoint qualifies evidence without changing the workspace's view/pin.
  const ledger = yield* verifyLedgerEffect({
    anchor: input.ledger.genesis,
    records: input.originals.map((step) => step.record),
    checkpoint: { head: input.ledger.head, length: input.ledger.length },
  });
  return yield* Effect.fromResult(verifyMachineSharingGeneration({ ...candidate, ledger }));
});
