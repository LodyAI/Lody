import type { LocalE2eePrepareResponseV2 } from '@lody/shared/e2ee-local-pairing';
import type {
  RemoteMachineOfferV2,
  RemoteMachineReported,
  RemoteMachineStatusV2,
} from '@lody/shared/e2ee-remote-pairing';
import type { E2eeDeviceAccess } from './e2ee-device';
export type E2eeMachineBootstrapAuthorizedReply = {
  status: 'authorized';
  userId: string;
  workspaces: Array<{
    id: string;
    name: string;
    slug: string | null;
    role: string;
    contentMode: 'e2ee';
    genesisHash: string;
  }>;
};
export type E2eeMachineBootstrapReply =
  | E2eeMachineBootstrapAuthorizedReply
  | { status: 'unauthorized'; reason: string };
export type E2eeMachinePairingRequests = {
  /** The approver's signed v2 command (formats-v1 §16.1). */
  begin: E2eeDeviceAccess & { offer: RemoteMachineOfferV2 };
  claim: {
    workspaceId: string;
    pairingSessionId: string;
    token: string;
    material: LocalE2eePrepareResponseV2;
    claimMac?: string;
    /** Self-described hostname and OS, outside the claim MAC; display only. */
    reported?: RemoteMachineReported;
    /** The caller reads `location.region` and `reported`; older readers parse statuses strictly. */
    includeDetails?: true;
  };
  inspect: E2eeDeviceAccess & { pairingSessionId: string; includeDetails?: true };
  cancel: E2eeDeviceAccess & { pairingSessionId: string };
  complete: E2eeDeviceAccess & { pairingSessionId: string; includeBootstrap?: true };
};
export type E2eeMachinePairingStatus = RemoteMachineStatusV2;
export type E2eeMachinePairingCompleteReply = E2eeMachinePairingStatus & {
  bootstrap?: E2eeMachineBootstrapReply;
};
