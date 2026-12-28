import { Context, type Effect, type Layer } from 'effect';
import type { E2eeWorkflows, LedgerJoin, LedgerView } from '@lody/e2ee-core';
import type { RetainedLedgerState } from '@lody/e2ee-core/protocol';
import {
  ClientKeyCustody,
  ClientIdentityOriginals,
  ClientInstallationStore,
  ClientCustodyWriter,
  ClientPairingOriginalStore,
  DeviceIdentity,
  WorkspaceScope,
  LedgerJoinSource,
  LedgerSync,
  LedgerLog,
  LedgerPinStore,
  LedgerViewSource,
  SubmissionJournal,
  KeyProtector,
  CandidateProtector,
  ClientRpcOriginalStore,
  ClientApprovalEvidenceStore,
  type ClientCustodyBinding,
  type ClientCustodyScope,
  type ClientPairingKey,
} from '@lody/e2ee-core/services';
import type {
  E2eeContentToken,
  E2eeContentTokenRequest,
  E2eeContentStreamGcToken,
  E2eeContentStreamGcTokenRequest,
  E2eeDeviceAccess,
  E2eeMemberOffer,
  E2eeMemberReplies,
} from '@lody/cloud-api';
import type {
  E2eeMachineSharingView,
  E2eeMachineSharingWriteResult,
  E2eeMachineSharingChange,
} from '@lody/platform';
import type { PersonalPairingOffer } from './pairing';
import type { PersonalHistoryPages } from './admission';

/** Actual verified approval inputs. A ready receipt or server status is never supplied in place of these bytes. */
export type PersonalApproval = {
  readonly view: LedgerView;
  readonly offer: PersonalPairingOffer;
} & (
  | { readonly kind: 'history'; readonly pages: PersonalHistoryPages }
  | { readonly kind: 'checkpoint'; readonly origin: LedgerJoin['origin'] }
  | { readonly kind: 'retained'; readonly state: RetainedLedgerState; readonly offset: string }
);
/** Ledger owners remain independent of key I/O. Preserve the existing origin, exact suffix and rollback pin across incarnations. */
export type PersonalControlPorts = LedgerSync | LedgerLog | LedgerPinStore | SubmissionJournal;
/** Concrete storage and backend ports; identity, verified ledger and protectors are supplied by this host. */
export type PersonalKeyPorts = Exclude<
  Layer.Services<typeof E2eeWorkflows>,
  | DeviceIdentity
  | WorkspaceScope
  | LedgerViewSource
  | LedgerPinStore
  | LedgerLog
  | SubmissionJournal
  | KeyProtector
  | CandidateProtector
>;
/** A native dial-only iroh endpoint bound to this device's ledger key. Network
 * waits never hold session locks; any failure means "use Streams RPC". */
export interface PersonalIrohEndpoint {
  hasConnection(endpointId: string): Promise<boolean>;
  connectionPath?(endpointId: string): Promise<'direct' | 'relay' | 'none'>;
  warm(endpointId: string, timeoutMs: number): Promise<void>;
  call(
    endpointId: string,
    request: Uint8Array,
    connectTimeoutMs: number
  ): Promise<{ nextReply(): Promise<Uint8Array | null>; cancel(): void }>;
  close(): Promise<void>;
}

/** Trusted platform implementation, with no default filesystem, account or network implementation.*/
export class PersonalHostPlatform extends Context.Service<
  PersonalHostPlatform,
  {
    readonly scope: ClientCustodyScope;
    readonly protection: 'web-crypto' | 'os-keystore';
    /** Lazy, installation-specific sealed originals and device-authenticated delivery.
     * Never acquired by ordinary document or workspace-key operations. */
    privateKeys?(
      binding: ClientCustodyBinding,
      credential: Uint8Array
    ): import('./private-sessions').PrivateKeyPorts;
    /** Captures the full binding. create is only called by explicit preparation under the custody writer. */
    custody(
      binding: ClientCustodyBinding,
      candidateRequest?: ClientPairingKey
    ): Layer.Layer<
      ClientKeyCustody | ClientIdentityOriginals,
      unknown,
      ClientInstallationStore | ClientCustodyWriter | ClientPairingOriginalStore
    >;
    /** Requalify the preserved feed origin from approval's original proof, never reset pins or use another identity's submission slot. */
    control(
      binding: ClientCustodyBinding,
      credential: Uint8Array,
      approval: PersonalApproval
    ): Layer.Layer<PersonalControlPorts, unknown>;
    /** Acquire only after current personal admission. Independent key acquisition failures leave ledger owners usable. */
    keys(
      binding: ClientCustodyBinding,
      credential: Uint8Array
    ): Layer.Layer<PersonalKeyPorts, unknown, DeviceIdentity | WorkspaceScope>;
    /** Immutable public proof pages, captured for this incarnation. */
    evidence(
      binding: ClientCustodyBinding
    ): Layer.Layer<ClientApprovalEvidenceStore, unknown, DeviceIdentity | WorkspaceScope>;
    /**
     * Optional native iroh transport (mobile shells). `open` receives a copy of the
     * device seed exactly once per session and must hand it straight to native code
     * (it is wiped when `open` settles). Absence keeps encrypted Streams RPC.
     */
    iroh?: {
      open(seed: Uint8Array): Promise<PersonalIrohEndpoint>;
    };
    /** Optional closed product RPC support; absence is reported unsupported. */
    rpc?(
      binding: ClientCustodyBinding
    ): Layer.Layer<ClientRpcOriginalStore, unknown, DeviceIdentity | WorkspaceScope>;
    /** Device-authenticated dedicated content/attachment grants. Captured inside the session; credentials never reach product callers. */
    contentToken?(
      binding: ClientCustodyBinding,
      credential: Uint8Array,
      request: Omit<E2eeContentTokenRequest, 'workspaceId' | 'credential' | 'cliToken'>
    ): Effect.Effect<E2eeContentToken, unknown>;
    /** Device-authenticated short-lived stream-GC grant for deleted conversations. Credentials stay inside the session. */
    contentStreamGcToken?(
      binding: ClientCustodyBinding,
      credential: Uint8Array,
      request: Omit<E2eeContentStreamGcTokenRequest, 'workspaceId' | 'credential' | 'cliToken'>
    ): Effect.Effect<E2eeContentStreamGcToken, unknown>;
    /** Optional device-authenticated member invitation relay. The session supplies its
     * own credential; product callers never see it. Absence does not advertise team
     * management. Replies are untrusted until the session verifies them. */
    members?: {
      createInvitation(
        access: E2eeDeviceAccess,
        input: { offer: E2eeMemberOffer; email?: string }
      ): Effect.Effect<E2eeMemberReplies['createInvitation'], unknown>;
      pending(access: E2eeDeviceAccess): Effect.Effect<E2eeMemberReplies['pending'], unknown>;
      read(
        access: E2eeDeviceAccess,
        requestId: string
      ): Effect.Effect<E2eeMemberReplies['read'], unknown>;
      reject(
        access: E2eeDeviceAccess,
        requestId: string
      ): Effect.Effect<E2eeMemberReplies['reject'], unknown>;
      revoke(
        access: E2eeDeviceAccess,
        token: string
      ): Effect.Effect<E2eeMemberReplies['revoke'], unknown>;
      /** Joining side, authenticated by the account login only: the joining device has
       * no admitted credential yet. Submission is retried with the retained original. */
      submit?(input: {
        token: string;
        keyPackageHex: string;
        requestMac?: string;
      }): Effect.Effect<E2eeMemberReplies['submit'], unknown>;
      /** Relay state for this account's own request. `committed` is a hint; only the
       * verified signed history admits the device. */
      claim?(input: {
        workspaceId: string;
        requestId: string;
      }): Effect.Effect<E2eeMemberReplies['claim'], unknown>;
      /** Retire this account's earlier request before joining from another invitation.
       * Only `cancelled` (terminal, expired, revoked, or explicitly cancelled pre-CAS)
       * lets the old identity move on. */
      retire?(input: {
        token: string;
        keyPackageHex: string;
        cancelPending?: boolean;
      }): Effect.Effect<E2eeMemberReplies['retire'], unknown>;
    };
    /** Real optional policy host. Uses existing core policy verification/pins; absence does not advertise sharing. */
    machineSharing?(
      binding: ClientCustodyBinding,
      credential: Uint8Array
    ): Layer.Layer<
      PersonalMachineSharing,
      unknown,
      | DeviceIdentity
      | WorkspaceScope
      | LedgerViewSource
      | import('@lody/e2ee-core').InstalledEpochHistory
    >;
    /** Persistent remote CLI approval ports, bound to this exact installation. */
    remoteMachine?(
      binding: ClientCustodyBinding,
      credential: Uint8Array
    ): import('./remote-machine').PersonalRemoteMachinePorts;
    /** Confirmed removal of the current installation's membership for this pending
     * invitation. Permits preparing a replacement only, never admission. */
    confirmsMemberRemoval?(
      binding: ClientCustodyBinding,
      next: PersonalPairingOffer
    ): Effect.Effect<boolean, unknown>;
    /** Replacement requires actual quiescence of every owner of the old incarnation before its atomic switch. */
    drainOld?(binding: ClientCustodyBinding): Effect.Effect<void, unknown>;
    /** Upper bound of each remote round held under a serial permit; see `boundedBy`. */
    readonly deadlines?: import('./deadline').PersonalHostDeadlines;
  }
>()('@lody/e2ee-client/Platform') {}

/** Exact public exchange request retained before any network call. */
export interface PersonalExchange {
  readonly version: 1;
  readonly action: 'begin' | 'claim' | 'cancel';
  readonly accountId: string;
  readonly workspaceId: string;
  readonly genesisHash: string;
  readonly pairingSessionId: string;
  readonly requestHex: string;
}
/** Relay hints are not consent. Approved responses must be verified from the pinned ledger anchor or signed history. */
export interface PersonalExchangeResponse extends Omit<PersonalExchange, 'action'> {
  readonly status: 'pending' | 'admitting' | 'cancelled' | 'conflict' | 'approved';
  readonly history?: PersonalHistoryPages;
}
/** Remote capability captures the authenticated account; the host additionally compares every echoed scope and request. */
export class PersonalHostRemote extends Context.Service<
  PersonalHostRemote,
  {
    readonly accountId: string;
    exchange(request: PersonalExchange): Effect.Effect<PersonalExchangeResponse, unknown>;
    /** Full signed originals for qualifying an already approved snapshot's prefix.
     * The credential is borrowed only through settlement; pages never grant admission. */
    history?(credential: Uint8Array): Effect.Effect<PersonalHistoryPages, unknown>;
    /** Positional history and streamed checkpoint snapshot routes for `joinFromAnchor`. */
    joinSource?(credential: Uint8Array): LedgerJoinSource['Service'];
  }
>()('@lody/e2ee-client/Remote') {}

/** Purpose-bound policy capability built within the approved session. Never expose generic signing or epoch keys to product code. */
export class PersonalMachineSharing extends Context.Service<
  PersonalMachineSharing,
  {
    read(machineId: string): Effect.Effect<E2eeMachineSharingView, unknown>;
    update(
      machineId: string,
      generation: string,
      requestId: string,
      change: E2eeMachineSharingChange
    ): Effect.Effect<E2eeMachineSharingWriteResult, unknown>;
  }
>()('@lody/e2ee-client/MachineSharing') {}
