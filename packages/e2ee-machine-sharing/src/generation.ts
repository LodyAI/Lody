import { Effect } from 'effect';
import {
  verifyMachineSharingGeneration,
  type LedgerView,
  type MachineSharingAdmission,
  type Bytes,
} from '@lody/e2ee-core/protocol';

/** Qualify the current machine's generation directly from the verified ledger state. */
export const machineSharingGenerationFromHistory = Effect.fnUntraced(function* (input: {
  ledger: LedgerView;
  machineId: string;
  device: Bytes.SigningPublicKey;
  originals?: readonly MachineSharingAdmission[];
}) {
  return yield* Effect.fromResult(
    verifyMachineSharingGeneration({
      ledger: input.ledger,
      machineId: input.machineId,
      device: input.device,
    })
  );
});
