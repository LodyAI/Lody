import type { E2eeWorkspaceHistoryPage } from './e2ee-workspaces';

/** Opaque device credential. Remote machines use an explicitly admitted, device-scoped service grant. */
export type E2eeDeviceAccess = { workspaceId: string; credential: string; cliToken?: string };
export type E2eeContentTokenRequest = E2eeDeviceAccess & {
  rejectedToken?: string;
  /** Separate RPC-only stream grant; never permits document or snapshot writes. */
  rpcOnly?: true;
};
export type E2eeContentToken = {
  /** Short-lived attachment-only grant; device credentials remain in the host. */
  attachmentToken?: string;
  token: string;
  bucketId: string;
  gatewayBaseUrl: string;
  /** Server-selected alternative Streams routes (currently `tokyo`); absent means the gateway only. */
  routeCandidates?: string[];
  expiresIn: number;
  expiresAt: number;
};
export type E2eeContentStreamGcTokenRequest = E2eeDeviceAccess & {
  rejectedToken?: string;
};
export type E2eeContentStreamGcToken = {
  token: string;
  bucketId: string;
  gatewayBaseUrl: string;
  shardHostSuffix?: string;
  expiresIn: number;
  expiresAt: number;
};
export type E2eeMailboxSlot = { genesis: string; epoch: number; recipient: string };
export type E2eeMailboxStatus = E2eeMailboxSlot & {
  revision: number;
  status: 'NeedsEnvelope' | 'EnvelopeStored' | 'InstallationReported' | 'Ineligible' | 'Obsolete';
};
export type E2eeMailboxPutReceipt = { frameHex: string; slot: E2eeMailboxStatus };
export type E2eeMailboxRequests = {
  put: E2eeDeviceAccess & { id: string; frameHex: string; includeReceipt?: true };
  read: E2eeDeviceAccess & { id: string };
  fetch: E2eeDeviceAccess & {
    epoch: number;
    cursor: string | null;
    limit: number;
    includeSlot?: true;
  };
  status: E2eeDeviceAccess & { slot: E2eeMailboxSlot };
  batchStatus: E2eeDeviceAccess & { slots: E2eeMailboxSlot[] };
  report: E2eeDeviceAccess & { reportHex: string; publicationHex?: string };
  repair: E2eeDeviceAccess & { slot: E2eeMailboxSlot; id: string; rejectedDigest?: string };
};
export type E2eeMailboxReplies = {
  put: E2eeMailboxPutReceipt | null;
  read: string | null;
  fetch: {
    items: { sender: string; frameHex: string }[];
    next: string | null;
    slot?: E2eeMailboxStatus;
  };
  status: E2eeMailboxStatus;
  batchStatus: E2eeMailboxStatus[];
  report: null;
  repair: null;
};
export type E2eeAppendRecordRequest = {
  workspaceId: string;
  requestId: string;
  recordHex: string;
  /**
   * Exact possession evidence of an admission (tag 1 or 4) as hex (formats-v1 §5,
   * at most 16 KiB); absent for every other record. The service checks it against the
   * record's `possessionDigest`, verifies it and retains it for the workspace's lifetime.
   */
  evidenceHex?: string;
  credentialHash?: string;
  /** R's derived credential, when a recovery device signs this record. */
  signerCredential?: string;
  /** Remote machine cancellation/admission fence. */
  machinePairingSessionId?: string;
  /** Personal join cancellation fence, consumed with the writer reservation. */
  pairingSessionId?: string;
};
export type E2eeAppendRecordReply = {
  status: string;
  recordHash: string;
  /** Untrusted suffix hint; clients must verify it against their pinned ledger. */
  historyPage?: E2eeWorkspaceHistoryPage;
};
