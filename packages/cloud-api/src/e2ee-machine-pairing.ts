import type { LocalE2eePrepareResponseV2 } from '@lody/shared/e2ee-local-pairing';
import type {
  RemoteMachineOfferV2,
  RemoteMachinePairingDescription,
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
  /**
   * Before claiming, the machine asks who the command will join so its terminal can name
   * them. `POST {offer.ingressUrl}/api/e2ee/machine-pairing/describe` with this JSON body,
   * authorized only by the command's one-time `token` for exactly this pairing session:
   * a wrong workspace, session or token is refused like an unknown session. It answers while
   * the session is pending or claimed and unexpired, changes nothing, and otherwise fails
   * with the claim's `{ code }` (for example `e2ee_pairing_expired_create_new_command`).
   * The reply is {@link E2eeMachinePairingDescription}.
   */
  describe: { workspaceId: string; pairingSessionId: string; token: string };
  inspect: E2eeDeviceAccess & { pairingSessionId: string; includeDetails?: true };
  cancel: E2eeDeviceAccess & { pairingSessionId: string };
  complete: E2eeDeviceAccess & { pairingSessionId: string; includeBootstrap?: true };
};
export type E2eeMachinePairingStatus = RemoteMachineStatusV2;
/** The command creator's account email and the workspace name; either may be `null`. */
export type E2eeMachinePairingDescription = RemoteMachinePairingDescription;
export type E2eeMachinePairingCompleteReply = E2eeMachinePairingStatus & {
  bootstrap?: E2eeMachineBootstrapReply;
};
