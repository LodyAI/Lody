import type {
  E2eeWorkspaceCreateRequest,
  E2eeAccountPairingMailboxPreview,
  E2eeWorkspaceCreateResult,
  E2eeWorkspaceHistoryPage,
  E2eeWorkspaceHistoryRequest,
  E2eePersonalPairingOffer,
  E2eeDeviceProfileUpdate,
  E2eeWorkspaceMemberProfilesRequest,
  E2eeWorkspaceMemberProfiles,
  WorkspaceAdmissionDescriptor,
  E2eeWorkspaceLedgerHead,
} from '@lody/cloud-api';

import type {
  E2eeAccountPairingRuntime,
  E2eeAutomaticPairingRuntime,
} from './e2ee-account-pairing';
import type { ReadonlyStore } from './store';
import type { PlatformSessionState } from './provider';

/** Progress bound to the signed-in applicant and the workspace of the signed request.
 * Approvers read the full request through memberJoinRequests. */
export type E2eeMemberJoinReceipt = Pick<
  import('@lody/cloud-api').E2eeMemberRequest,
  'accountId' | 'workspaceId' | 'requestId' | 'state'
>;

/** Synchronous, pure assembly of a borrowed runtime port. The application owns
 * resource acquisition, its executor and retirement (including unfinished close).
 * Do not acquire custody or perform I/O during this factory call. The live session
 * supplies account routing only; the runtime must verify every operation itself. */
/** Delivery of the current workspace key to an admitted member, tracked by its approver. */
/** `delivering`: a round for this member is running in the approver's main process. */
export type E2eeMemberKeyDeliveryState = 'pending' | 'delivering' | 'delivered' | 'failed';
export type E2eeMemberKeyDelivery = {
  requestId: string;
  state: E2eeMemberKeyDeliveryState;
  /** Public `e2ee_*` reason code of the last failure. */
  code?: string;
};
export type E2eeRuntimeFactory = (input: {
  readonly session: ReadonlyStore<PlatformSessionState>;
}) => E2eeWorkspaceRuntime | undefined;

/** Public creation intent. The host verifies accountId against its signed-in account. */
export interface E2eeWorkspacePrepareInput {
  readonly accountId: string;
  readonly requestId: string;
  readonly name: string;
  readonly slug: string;
}

/** Returned only after protected device and epoch keys have been durably read back.
 * This contains public signed bytes, never private keys. Retrying the same intent
 * returns the same original; changing any field under its requestId must fail.
 */
export interface E2eeWorkspacePrepared extends E2eeWorkspacePrepareInput {
  readonly genesisRecordHex: string;
  readonly genesisHashHex: string;
  readonly deviceCredentialHash: string;
}

/** Control-plane access, independent of the ordinary document/execution runtime.
 * Existence of this port does not enable encrypted chat, attachments or RPC.
 * The developer preference controls new creation only, never existing reads.
 */
export interface PlatformE2eeWorkspaces {
  readonly runtime?: E2eeWorkspaceRuntime;
  /** Observe an untrusted ledger change hint while a control surface is open.
   * The caller owns unsubscribe; notifications never grant authority. Errors leave
   * verified local reads usable. An absent port retains manual refresh.
   */
  readonly subscribeLedgerHead?: (
    input: { workspaceId: string },
    changed: (head: E2eeWorkspaceLedgerHead) => void,
    failed: (error: unknown) => void
  ) => () => void;
  /** Optional display directory. Names/images never establish permission, keys or identity pins. */
  readonly memberProfiles?: (
    input: E2eeWorkspaceMemberProfilesRequest
  ) => Promise<E2eeWorkspaceMemberProfiles>;
  /** Best-effort display update for an admitted device owned by the live account.
   * Does not grant access. The caller never submits another device's local metadata. */
  readonly reportDeviceProfile?: (input: E2eeDeviceProfileUpdate) => Promise<null>;
  /** Absent when this platform has no installed, persistent key-custody adapter.
   * A failed/unknown creation preserves its original local intent for reconciliation.
   */
  readonly prepareCreation?: (input: E2eeWorkspacePrepareInput) => Promise<E2eeWorkspacePrepared>;
  /** Commit exactly the prepared signed genesis. Unknown outcomes must retry the
   * same request, never generate another identity or silently create plaintext.
   */
  readonly create: (input: E2eeWorkspaceCreateRequest) => Promise<E2eeWorkspaceCreateResult>;
  readonly deleteWorkspace: (request: {
    workspaceId: string;
  }) => Promise<{ workspaceId: string; deleted: true }>;
  /** Resolve persisted mode or explicit legacy admission. Workspaces with local
   * encrypted evidence or an encrypted listing need it before cloud attachment;
   * others open provisionally and are verified in the background.
   * Legacy admission does not classify a workspace as plaintext. Cached IDs,
   * missing fields and unknown modes are never inferred to be plaintext proof.
   */
  readonly describe: (input: { workspaceId: string }) => Promise<WorkspaceAdmissionDescriptor>;
  /** Read original records from genesis through one fixed advertised checkpoint.
   * The caller verifies continuity/signatures and its independent genesis pin.
   */
  readonly history: (input: E2eeWorkspaceHistoryRequest) => Promise<E2eeWorkspaceHistoryPage>;
}

/** Public status of a host-owned runtime. No secret key material crosses this port. */
/** Scope of the key round after a ledger refresh; see {@link E2eeRuntimePort.refresh}. */
export type E2eeRefreshKeyMode = 'none' | 'receive' | 'distribute' | 'full';
export interface E2eeRefreshOptions {
  readonly keyMode?: E2eeRefreshKeyMode;
  /** Optional narrowing filter (recipient deviceId hex) for immediate post-admission distribution. */
  readonly recipients?: readonly string[];
}
export interface E2eeRuntimeStatus {
  readonly workspaceId: string;
  readonly genesisHash: string;
  readonly length: number;
  readonly headHash: string;
  readonly stateDigest: string;
  readonly position: string | null;
  readonly epoch: number;
  readonly rotationRequired: boolean;
  /** Ephemeral host reader owner; never persisted or an authorization credential. */
  readonly readerOwner?: string;
  /** Current self membership, derived only from the host's verified ledger. */
  readonly signingPublicKey?: string;
  /** This device's deviceId (lowercase hex), the signer its ledger records name. */
  readonly deviceId?: string;
  readonly membershipId?: string | null;
  readonly memberRole?: 'owner' | 'admin' | 'member' | 'guest' | null;
  readonly deviceKind: 'personal' | 'machine' | 'recovery' | null;
  readonly hasCurrentKey: boolean;
  /** Confirmed retained key for local history/admission; not authority for new seals.
   * Native sealing always selects the current verified epoch. */
  readonly writeEpoch?: number | null;
  /** Local credential availability only; the credential remains in the host. */
  readonly hasDeviceCredential?: boolean;
  readonly continuityPending: boolean;
  readonly upgradeRequiredAt?: number;
}
/** The host's own public export. Complete originals can recover prefix hashes
 * omitted by retained-state serialization at the same head and state digest. */
export interface E2eeRuntimeLedgerView {
  readonly status: E2eeRuntimeStatus;
  readonly stateHex: string;
  readonly recordsHex: readonly string[];
  /** Absolute ledger positions; a snapshot-origin host need not hold the prefix. */
  readonly recordPositions?: readonly number[];
}
/** Facts from the host's current verified ledger, never cloud projections. */
export interface E2eeManagementState {
  readonly epoch: number;
  readonly rotationRequired: boolean;
  readonly mayRotate: boolean;
  readonly updatePending: boolean;
  /** A management command (rotate or revoke) is running on this device now. */
  readonly updateInProgress?: boolean;
  readonly recoveryIssue?: 'candidate-unavailable';
  readonly devices: readonly {
    /** Transport public key: the handle revoke commands take. Never shown as the device ID. */
    key: string;
    /** Ledger deviceId, lowercase hex: what people see and what device notes are keyed by. */
    deviceId?: string;
    kind: 'personal' | 'machine' | 'recovery';
    /** Account display lookup key derived from this device's verified ledger member. */
    cryptoUserId?: string;
    machineId: string | null;
    self: boolean;
    mayRevoke: boolean;
    /** This device may revoke the row and publish a new key in one record (tag 12): another
     * active device of its own membership, signed by an owner or admin personal device. */
    mayRevokeAndRotate?: boolean;
    /** Removing this member's last personal device leaves recovery credentials as its only way back. */
    requiresRecoveryConfirmation?: boolean;
    /** Whether this member has an active recovery device in the verified ledger. */
    recoveryDeviceAvailable?: boolean;
  }[];
}
/** Purpose-limited account-pairing admission signing. It exposes only the operations
 * one already-open personal session needs to approve another device; no general
 * signing, ledger write or custody capability crosses this port. */
export interface E2eeAccountApprovalSession {
  /** This session's admitted personal-device transport key, lowercase hex. */
  readonly device: string;
  /** This session's deviceId, lowercase hex: the signer its admission records name. */
  readonly deviceId: string;
  /** Signs the tag 4 admission for one request row after verifying its `possess/v3`
   * evidence; returns the record and the exact evidence it must be submitted with. */
  sign(row: {
    possessionEvidence: Uint8Array;
  }): Promise<{ requestId: string; record: Uint8Array; evidence: Uint8Array }>;
  settle(record: Uint8Array, refresh?: boolean): Promise<'committed' | 'lost' | 'unknown'>;
  /** The admission still in force for the row's device in the verified ledger, after
   * verifying the row's evidence, delivered again instead of signing; `null` when the
   * device is not admitted. */
  original?(row: { possessionEvidence: Uint8Array }): Promise<Uint8Array | null>;
  /** Optional local transport optimizations; all originals pass the existing verifier. */
  checkpoint?(): Promise<{ headHash: string; length: number; position?: string }>;
  ingest?(page: E2eeWorkspaceHistoryPage): Promise<void>;
  prepareDelivery?(recipient: string): Promise<{ id: string; frameHex: string } | null>;
  access(): Promise<{ workspaceId: string; credential: string }>;
  refresh(): Promise<void>;
  /** Runs this session's existing key round once, so the device it just admitted
   * receives the current epoch key. Distribution targets only verified ledger devices. */
  keyRound(): Promise<void>;
  /** Positive mailbox evidence for `device` at the current epoch: 'delivered', or a
   * public retryable `e2ee_*` code. */
  keyDeliveryEvidence(device: string): Promise<string>;
  /** Ends this holder's use of the approval session. When it opened a reader for
   * approval, the last release closes it so the workspace can drain. Idempotent. */
  release(): Promise<void>;
}

export type SignPermissionResponseInput = {
  readonly targetMachineId: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly outcome: unknown;
  readonly prompt: import('@lody/shared').PermissionResponsePromptBinding;
};
/** Purpose-limited host contract for desktop IPC and portable personal-device assembly. Opening existing content never creates an identity. */
export interface E2eeWorkspaceRuntime
  extends E2eeAccountPairingRuntime, E2eeAutomaticPairingRuntime {
  /** Explicit user gesture: open recovery inside this application. True means the requested workspace is ready. */
  openBrowserRecovery?(workspaceId: string): Promise<boolean>;
  /** Browser device admission requires explicit personal-computer consent even
   * when opening through recovery or another device. */
  requirePersonalComputer?: boolean;
  /** Supports caller-assigned lease labels before open settles. Closing one pending label fences that request without releasing other readers. */
  readonly readerLeases?: 'preallocated-v1';
  /** Portable hosts that can sign an account-pairing admission from an already
   * approved workspace session. Absence keeps the approver surface hidden. */
  accountApproval?(workspaceId?: string): Promise<E2eeAccountApprovalSession>;
  /** Receive after verified account admission, before requesting any new history. */
  activateAccountPairing?(
    workspaceId: string,
    preview?: E2eeAccountPairingMailboxPreview
  ): Promise<void>;
  readMachineSharing?(
    workspaceId: string,
    machineId: string
  ): Promise<import('./e2ee-machine-sharing').E2eeMachineSharingView>;
  updateMachineSharing?(
    workspaceId: string,
    machineId: string,
    generation: string,
    requestId: string,
    change: import('./e2ee-machine-sharing').E2eeMachineSharingChange
  ): Promise<import('./e2ee-machine-sharing').E2eeMachineSharingWriteResult>;

  managementState?(workspaceId: string): Promise<E2eeManagementState>;
  updateKeys?(workspaceId: string): Promise<void>;
  revokeDevice?(
    workspaceId: string,
    signingPublicKey: string,
    confirmation?: { confirmedRecoveryOnly: true }
  ): Promise<void>;
  /** Revoke another device of this member and publish a new key in one signed record;
   * the remaining devices, this one included, receive the new key. */
  revokeDeviceAndRotate?(workspaceId: string, signingPublicKey: string): Promise<void>;
  /** Explicit management intent; the host signs once and retains the exact original. */
  removeMember?(workspaceId: string, membershipId: string): Promise<void>;
  /** True when an owner's `removeMember` publishes the next epoch in the same record
   * (tag 8), so callers must not trigger a second key rotation after removal. */
  readonly ownerRemovalRotatesKey?: boolean;
  /** Owner-only Admin promotion/demotion, checked against the latest verified ledger. */
  setMemberRole?(
    workspaceId: string,
    membershipId: string,
    role: 'admin' | 'member'
  ): Promise<void>;
  /** Owner-only transfer to an existing member, checked against the latest verified ledger. */
  transferOwnership?(workspaceId: string, membershipId: string): Promise<void>;
  /** Create public email/link pins using a current manager's native device. */
  createMemberInvitation?(input: {
    workspaceId: string;
    mode: 'email' | 'link';
    email?: string;
  }): Promise<import('@lody/cloud-api').E2eeMemberOffer>;
  prepareMemberJoin?(
    offer: import('@lody/cloud-api').E2eeMemberOffer,
    options?: { readonly linkSecret?: string }
  ): Promise<E2eeMemberJoinReceipt>;
  /** The retained team join for this workspace. `joined` says this device's admission was
   * already accepted, so a reopened join page can show it joined at once; the page still
   * claims to confirm. `submitted === false` says the request was persisted locally before
   * the initial relay submit succeeded and must be resubmitted idempotently. Hosts that
   * omit either field keep the ordinary resume. `safetyNumber` comes from the retained
   * package itself, never from a relay reply: the applicant reads it out to an approver
   * who cannot check the request. */
  pendingMemberJoin?(workspaceId: string): Promise<{
    offer: import('@lody/cloud-api').E2eeMemberOffer;
    requestId: string | null;
    safetyNumber?: string;
    joined?: boolean;
    submitted?: boolean;
    upgradeRequired?: boolean;
  } | null>;
  /** Explicitly cancel this device's pre-CAS pending member join request so the user can
   * switch to another invitation. An admitting or committed request is never cancelled. */
  cancelPendingMemberJoin?(
    workspaceId: string,
    expectedRequestId?: string
  ): Promise<{ state: string }>;
  memberJoinRequests?(
    workspaceId: string
  ): Promise<import('@lody/cloud-api').E2eeMemberReplies['pending']>;
  /** Optional push hint that pending member join requests changed for this workspace.
   * Grants nothing: callers still read `memberJoinRequests`, keep their poll as a
   * fallback, and release the subscription when unmounting or leaving the workspace. */
  subscribePendingMemberRequests?(workspaceId: string, changed: () => void): () => void;
  /** Unattended automatic mode is disabled; only `'explicit'` administrator approval is permitted.
   * `keyPackageHex` is the package the administrator reviewed: the host refuses any other one. */
  approveMemberJoin?(
    workspaceId: string,
    requestId: string,
    mode: 'automatic' | 'explicit',
    keyPackageHex: string
  ): Promise<{ admitted: boolean; keyPending: boolean; keyDelivery?: E2eeMemberKeyDeliveryState }>;
  /** Main-owned key delivery after admission. Reason codes only; never key or token bytes. */
  memberKeyDeliveries?(workspaceId: string): Promise<{ items: E2eeMemberKeyDelivery[] }>;
  /** Retry a failed delivery now, skipping its backoff; returns the new state. */
  retryMemberKeyDelivery?(workspaceId: string, requestId: string): Promise<E2eeMemberKeyDelivery>;
  /** `allowed`: this device signed the admission of this request before, and the ledger has not
   * decided it. Those bytes may still be appended, so nothing was refused; approving again
   * settles them. */
  rejectMemberJoin?(
    workspaceId: string,
    requestId: string
  ): Promise<{ state: 'rejected' | 'allowed' }>;
  revokeMemberInvitation?(workspaceId: string, token: string): Promise<{ revoked: true }>;
  claimMemberJoin?(
    workspaceId: string,
    requestId: string,
    recoveryAnchor?: { readonly checkpointPosition: number; readonly checkpointHash: string }
  ): Promise<{ ready: boolean; state: string }>;
  personalPairingOffer?(workspaceId: string): Promise<E2eePersonalPairingOffer>;
  preparePersonalJoin?(
    offer: E2eePersonalPairingOffer
  ): Promise<{ pairingSessionId: string; signingPublicKey: string; status: string }>;
  /** Query only the host's retained local request; never creates a session. */
  pendingPersonalJoin?(workspaceId: string): Promise<{
    pairingSessionId: string;
    signingPublicKey?: string;
    offer: E2eePersonalPairingOffer;
  } | null>;
  inspectPersonalJoin?(
    workspaceId: string,
    pairingSessionId: string
  ): Promise<{
    pairingSessionId: string;
    signingPublicKey: string;
    encryptionPublicKey: string;
    credentialHash: string;
    protection: 'os-keystore' | 'web-crypto';
  }>;
  approvePersonalJoin?(
    workspaceId: string,
    pairingSessionId: string
  ): Promise<{ admitted: true; invitationPublished: boolean }>;
  claimPersonalJoin?(
    workspaceId: string,
    pairingSessionId: string
  ): Promise<{ ready: boolean; status: string }>;
  cancelPersonalJoin?(
    workspaceId: string,
    pairingSessionId: string
  ): Promise<{ status: 'cancelled' }>;
  /** Local identity only; never authorizes a cloud request. */
  account(options?: {
    token?: string;
  }): Promise<{ userId: string; source: 'network' | 'offline' } | null>;
  /** `payload` is the encoded command for `lody machine pair --offer` or the installer's
   * `--e2ee-offer`; it holds the in-memory claim secret, so it is shown, never stored. */
  beginRemoteMachinePairing?(workspaceId: string): Promise<
    import('@lody/shared/e2ee-remote-pairing').RemoteMachineStatusV2 & {
      command: string;
      payload: string;
    }
  >;
  inspectRemoteMachinePairing?(
    workspaceId: string,
    pairingSessionId: string
  ): Promise<
    import('@lody/shared/e2ee-remote-pairing').RemoteMachineStatusV2 & {
      summary: string | null;
      macVerified?: boolean;
    }
  >;
  approveRemoteMachinePairing?(
    workspaceId: string,
    pairingSessionId: string,
    summary: string
  ): Promise<{ admitted: boolean; ready: boolean }>;
  cancelRemoteMachinePairing?(
    workspaceId: string,
    pairingSessionId: string
  ): Promise<import('@lody/shared/e2ee-remote-pairing').RemoteMachineStatusV2>;
  /** Prepare public same-user machine evidence; this never admits the device. */
  prepareLocalAgent?(workspaceId: string): Promise<{
    pairingSessionId: string;
    protection: 'os-keystore' | 'file';
    admitted: boolean;
    /** The machine's ledger deviceId, lowercase hex. */
    deviceId?: string;
  }>;
  /** Explicit approval only; retries reconcile the persisted original ledger record. */
  admitLocalAgent?(
    workspaceId: string,
    pairingSessionId: string
  ): Promise<{ admitted: true; ready: boolean }>;
  /**
   * Ledger refresh, then an optional key round. `keyMode` selects its scope: `none`
   * skips it, `receive` only installs this device's current key, `distribute` only
   * sends this device's deliveries, `full` runs every phase. Without `keyMode`, each host keeps its
   * default (desktop `full`, portable `none`).
   */
  refresh(workspaceId: string, options?: E2eeRefreshOptions): Promise<E2eeRuntimeStatus>;
  contentStreamsToken(
    workspaceId: string,
    rejectedToken?: string,
    rpcOnly?: true
  ): Promise<import('@lody/cloud-api').E2eeContentToken>;
  contentStreamGcToken?(
    workspaceId: string,
    rejectedToken?: string
  ): Promise<import('@lody/cloud-api').E2eeContentStreamGcToken>;
  seal(
    workspaceId: string,
    input: E2eeContentSeal
  ): Promise<{ header: Uint8Array; sealed: Uint8Array }>;
  openContent(workspaceId: string, input: E2eeContentOpen): Promise<Uint8Array>;
  /** Purpose-bound native preparation; persists the original before returning ciphertext. */
  prepareFeatureRpc?(
    workspaceId: string,
    input: import('@lody/shared/e2ee-rpc').E2eeFeatureInput
  ): Promise<import('@lody/shared/e2ee-rpc').E2eePreparedDispatch>;
  acceptFeatureRpcResponse?(
    workspaceId: string,
    input: import('@lody/shared/e2ee-rpc').E2eeFeatureInput,
    frame: string
  ): Promise<import('@lody/shared/local-machine-rpc').LocalMachineRpcResponse | null>;
  privateRole?(workspaceId: string, session: string): Promise<'owner' | 'reader'>;
  privateDirectory?(workspaceId: string): Promise<{ member: string; sessions: string[] }>;
  privateSharing?(
    workspaceId: string,
    session: string
  ): Promise<{
    request: string;
    audience: string[];
    members: { membershipId: string; cryptoUserId: string }[];
  }>;
  setPrivateSharing?(
    workspaceId: string,
    session: string,
    expected: string,
    audience: readonly string[]
  ): Promise<string>;
  preparePrivateConversation?(workspaceId: string, machineId: string): Promise<string>;
  prepareDispatch?(
    workspaceId: string,
    targetMachineId: string,
    input: import('@lody/shared/e2ee-rpc').E2eeDispatchInput
  ): Promise<import('@lody/shared/e2ee-rpc').E2eePreparedDispatch>;
  /** Sign one schedule declaration with this device. The host computes the definition
   * fingerprint from the document; it is never a general signing capability. */
  signScheduleDeclaration?(
    workspaceId: string,
    document: Pick<import('@lody/shared').ScheduleDocument, 'definition' | 'prompt' | 'message'>,
    manualRunKey?: string
  ): Promise<string>;
  signForkClaimResolution?(
    workspaceId: string,
    input: {
      readonly targetMachineDeviceIdHex: string;
      readonly conflictSignerDeviceIdHex: string;
      readonly conflictPosition: number;
      readonly localHeadHex: string;
      readonly claimedHeadHex: string;
      readonly requestIdHex?: string;
    }
  ): Promise<{ readonly envelopeHex: string }>;
  /** Sign one permission prompt response with this device. The host computes the
   * canonical prompt and outcome digest; callers never supply a digest or signer. */
  signPermissionResponse?(workspaceId: string, input: SignPermissionResponseInput): Promise<string>;
  /**
   * Optional iroh route (desktop main with relays and the native module). `irohReady`
   * reports a live connection to the machine's ledger device and starts one when
   * absent; `irohCall` carries one already prepared envelope and returns its reply
   * frames, which the caller verifies with the accept methods. Neither prepares,
   * signs nor authorizes anything; failures mean "use Streams RPC".
   */
  irohPath?(workspaceId: string, targetMachineId: string): Promise<'direct' | 'relay' | 'none'>;
  irohReady?(workspaceId: string, targetMachineId: string): Promise<boolean>;
  irohCall?(
    workspaceId: string,
    targetMachineId: string,
    envelope: { id: string; frame: string },
    timeoutMs: number
  ): Promise<string[]>;
  /** Verify and retain a correlated target-signed delivery ACK, never an execution result. */
  acceptDispatchResponse?(
    workspaceId: string,
    targetMachineId: string,
    input: import('@lody/shared/e2ee-rpc').E2eeDispatchInput,
    frameHex: string
  ): Promise<import('@lody/shared/e2ee-rpc').E2eeDispatchAck>;
  /** Explicitly archive local originals and require fresh independently approved pairing. */
  resetIdentity?(input: {
    workspaceId?: string;
    resetId: string;
    confirm: true;
    expectedAccountId?: string;
  }): Promise<{ archive: string | null }>;
  /** Archive the local CLI machine identity; retain the desktop personal identity. */
  resetLocalAgent?(input: { workspaceId: string; resetId: string; confirm: true }): Promise<void>;
  recordCreated(input: {
    workspaceId: string;
    genesisHash: string;
    requestId?: string;
  }): Promise<void>;
  open(
    workspaceId: string,
    observed?: { genesisHash: string; headHash: string; length: number },
    expectedAccountId?: string,
    readerOwner?: string
  ): Promise<E2eeRuntimeStatus>;
  close(workspaceId: string, expectedAccountId?: string, readerOwner?: string): Promise<void>;
  /** Read retained verified identity without granting this window a reader.
   * The host binds the expected account and releases its temporary read before
   * returning. Missing on older hosts; callers must not fall back to status. */
  readIdentity?(input: { accountId: string; workspaceId: string }): Promise<{
    workspaceId: string;
    genesisHash: string;
  }>;
  status(workspaceId: string): Promise<E2eeRuntimeStatus>;
  /** The durable `upgrade-required` halt position, or null. A single local read for an open
   * reader, cheap enough for every send attempt, chunk and retry; never a cache. Hosts
   * without it are checked through `status`. */
  upgradeHalt?(workspaceId: string): Promise<number | null>;
  ingestLedgerRecords(
    workspaceId: string,
    page: E2eeWorkspaceHistoryPage
  ): Promise<E2eeRuntimeStatus>;
  ledgerView(workspaceId: string): Promise<E2eeRuntimeLedgerView>;
}

/** Purpose-bound IPC input. Functions, signing keys and document keys never cross. */
export type E2eeContentRoom =
  | { kind: 'meta' }
  | { kind: 'doc'; docId: string }
  | { kind: 'flock'; flockDocId: string }
  | { kind: 'roost'; streamId: string };
export type E2eeContentContext = {
  protocol: 'loro-streams-crdt-payload-protection';
  version: 2;
  kind: 'update_batch' | 'snapshot';
  continuationOffset?: string;
};
export type E2eeContentSeal = {
  /** Minimum expected verified epoch. Hosts seal at their current epoch and reject future hints. */
  epoch: number;
  room: E2eeContentRoom;
  context: E2eeContentContext;
  plaintext: Uint8Array;
  additionalData: Uint8Array;
};
export type E2eeContentOpen = {
  room: E2eeContentRoom;
  context: E2eeContentContext;
  sealed: Uint8Array;
  header: Uint8Array;
  additionalData: Uint8Array;
};
