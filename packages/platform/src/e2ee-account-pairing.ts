/**
 * Host contract for account-wide personal device pairing (foundations Spec,
 * "Account-wide personal device pairing"). The host owns the pairing secret, every
 * tag check, the 10-minute lifetime check, terminal-state records and all signing;
 * the UI only displays host-verified results and forwards explicit choices.
 * Every method is optional: a host without them shows no account pairing surface.
 */

/** Typed host refusals the UI explains. Hosts attach one as `code` on the thrown error. */
export type E2eeAccountPairingErrorCode =
  /** A tag did not verify: the request or approval changed after it was created. */
  | 'pairing-tampered'
  /** The authenticated expiry passed, or the request reached another terminal state. */
  | 'pairing-expired'
  /** This host already used or finished this pairing secret. */
  | 'pairing-used'
  /** Another unfinished request owns pairing on this device; continue or cancel it first. */
  | 'pairing-elsewhere'
  /** The service refuses account pairing: it is switched off on this deployment. */
  | 'pairing-unavailable'
  /** The service refuses new requests for this account until its hourly limit resets. */
  | 'pairing-rate-limited'
  /** The native host cannot preserve the automatic request's original deadline. */
  | 'pairing-update-required'
  /** The entered pairing code belongs to no request, or to a request other than this one. */
  | 'pairing-code-mismatch';

const ERROR_CODES: readonly E2eeAccountPairingErrorCode[] = [
  'pairing-tampered',
  'pairing-expired',
  'pairing-used',
  'pairing-elsewhere',
  'pairing-unavailable',
  'pairing-rate-limited',
  'pairing-update-required',
  'pairing-code-mismatch',
];
/** Reads the typed refusal from a host error; anything else is an ordinary failure. */
export function accountPairingErrorCode(error: unknown): E2eeAccountPairingErrorCode | null {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? (error as { code: unknown }).code
      : null;
  return ERROR_CODES.find((known) => known === code) ?? null;
}

export type E2eeAccountPairingWorkspace = { workspaceId: string; name: string };
/** `deviceId`: the ledger identity the new device asks to add in this workspace, lowercase
 * hex, from its authenticated request. Absent on an older host. `admitted`: the approver's
 * verified ledger already contains it, so approving only delivers the admission again. */
export type E2eeAccountPairingApprovableWorkspace = E2eeAccountPairingWorkspace & {
  deviceId?: string;
  admitted?: true;
};

/** The new device's own retained request. */
export type E2eeAccountPairingRequestState = {
  /** Public request identity, supplied only by hosts supporting exact-ID cancellation. */
  lookupId?: string;
  direction: 'requester-shows' | 'approver-shows';
  /** Grouped pairing string, only while this device displays the code and it is open. */
  pairingString: string | null;
  /** The authenticated expiry this device created; never extended by a retry. */
  expiresAt: number;
  status: 'waiting' | 'joined' | 'declined' | 'expired' | 'upgrade-required';
  /** `blocked`: an unrelated, unfinished per-workspace pairing on this device must be
   * finished or cancelled before this workspace can be installed. */
  workspaces: (E2eeAccountPairingWorkspace & {
    state: 'pending' | 'joined' | 'blocked';
    /** What verified approvals say, independent of local installation progress:
     * `approved` is admitted and installs (or retries) until `joined`; `omitted` means
     * a verified approval arrived without it; `waiting` means none arrived yet. Hosts
     * that do not report it leave it absent. */
    approval?: 'waiting' | 'approved' | 'omitted';
    upgradeRequired?: boolean;
  })[];
};

/** Shown only after the host verified the request tag and its lifetime. */
export type E2eeAccountPairingPreview = {
  requestId: string;
  /** Supplied by the requesting device; display it as such. */
  deviceName: string;
  /** Estimated by the service from the request IP; display it as approximate. */
  approximateLocation: string | null;
  requestedAt: number;
  expiresAt: number;
  /** Requested workspaces where this device is an active personal device. */
  workspaces: E2eeAccountPairingApprovableWorkspace[];
  /** Requested workspaces this device cannot sign for; they stay pending. */
  unavailable: E2eeAccountPairingWorkspace[];
};

export type E2eeAccountPairingApproval = {
  workspaces: {
    workspaceId: string;
    outcome: 'admitted' | 'awaiting-delivery' | 'not-admitted';
  }[];
};

export interface E2eeAccountPairingRuntime {
  /** Start, or return the still-open, request of this device. Without a string the
   * host draws a new secret and shows it; with one it answers the approver's code. */
  requestAccountPairing?(input: {
    pairingString?: string;
    /** Optional shorter original deadline for an automatic request. */
    expiresAt?: number;
    /** Refuse replacing a different retained request in the native account owner. */
    preserveExisting?: true;
    workspaceId?: string;
    workspace?: { workspaceId: string; name: string; genesisHash: string; membershipId?: string };
    primaryWorkspace?: { workspaceId: string; name: string; genesisHash: string };
  }): Promise<E2eeAccountPairingRequestState>;
  /** The retained request and its latest verified progress; never creates one. */
  accountPairingRequest?(): Promise<E2eeAccountPairingRequestState | null>;
  /** Optional push hint that the relay's approvals for one request changed. It grants
   * nothing: callers still read `accountPairingRequest`, keep their poll as a fallback,
   * and release the subscription when the request ends or the page unmounts. */
  subscribeAccountPairingRequest?(lookupId: string, changed: () => void): () => void;
  /** Abandons and destroys the secret; a later request starts fresh. */
  cancelAccountPairing?(input?: { expectedLookupId: string }): Promise<void>;
  /** Reverse direction: this approved device shows a code for a new device to scan.
   * `lookupId` is the code's public relay lookup key (never secret), for
   * `subscribeAccountPairingApproval`; an older host may omit it. */
  accountPairingCode?(): Promise<{ pairingString: string; expiresAt: number; lookupId?: string }>;
  /** Optional push hint that a request arrived under this device's shown code. It grants
   * nothing: callers still read `inspectAccountPairing`, keep their poll as a fallback,
   * and release the subscription when they stop showing the code or the page unmounts. */
  subscribeAccountPairingApproval?(lookupId: string, changed: () => void): () => void;
  /** Fetches and verifies the request for a code. `null` means no request has been
   * submitted under it yet (reverse direction). Refuses with a typed code. */
  inspectAccountPairing?(pairingString: string): Promise<E2eeAccountPairingPreview | null>;
  /** Signs the selected workspaces once and resumes after failure without re-signing. */
  approveAccountPairing?(input: {
    pairingString: string;
    requestId: string;
    workspaceIds: string[];
  }): Promise<E2eeAccountPairingApproval>;
  declineAccountPairing?(input: { pairingString: string; requestId: string }): Promise<void>;
}

/**
 * A new device's automatic request (proposal 2026-12-03 §11). The device draws its own
 * pairing secret through `requestAccountPairing` and shows it; the request it announces
 * to the account's other devices is discovery only and grants nothing.
 */
export type E2eeAutomaticPairingState = {
  id: string;
  workspaceId: string;
  workspaceName: string;
  deviceName: string;
  expiresAt: number;
  /** The grouped 128-bit pairing code this device shows, as text and as a QR code, while
   * its request waits. An approving device must type or scan it; nothing else approves. */
  pairingString: string | null;
  /** `revoked` / `removed`: this device's exact access loss for this workspace ended the
   * requester; only the device (`revoked`) can pair again. Never reported by approvers. */
  phase:
    | 'preparing'
    | 'waiting'
    | 'syncing'
    | 'joined'
    | 'declined'
    | 'expired'
    | 'cancelled'
    | 'revoked'
    | 'removed'
    | 'upgrade-required';
};
/** An announced request as an approving device sees it. It carries no code: the person
 * types or scans the code the new device shows. `deviceName` is the requester's own,
 * unverified label. */
export type E2eeAutomaticPairingReview = Omit<E2eeAutomaticPairingState, 'pairingString'> & {
  /** The host-verified account pairing request, present once a matching code was entered. */
  requestId?: string;
  /** When that request was made. Display only. */
  requestedAt?: number;
  /** Estimated by the service from the request IP; display it as approximate. Null when it
   * has none; present with `requestedAt`. */
  approximateLocation?: string | null;
  /** Requested workspaces this device can approve, the request's own `workspaceId`
   * first. Present only after `verifyAutomaticPairingCode` accepted the entered code. */
  workspaces?: readonly E2eeAccountPairingApprovableWorkspace[];
  /** Requested workspaces this device cannot sign for; they stay pending for another device.
   * Present only after `verifyAutomaticPairingCode` accepted the entered code. */
  unavailable?: readonly E2eeAccountPairingWorkspace[];
  /** The announcement this one renews, as last listed here: its device kept asking. Told
   * from the workspace and the unverified name alone, so it decides only whether to ask
   * again by itself. */
  replaces?: string;
};
/** Optional real runtime capability. Discovery alone never grants access. */
export interface E2eeAutomaticPairingRuntime {
  /** Optional push hints; verification still occurs through the ordinary runtime reads. */
  subscribeAutomaticPairing?(changed: () => void): () => void;
  startAutomaticPairing?(workspaceId: string): Promise<E2eeAutomaticPairingState>;
  automaticPairingState?(workspaceId: string): Promise<E2eeAutomaticPairingState | null>;
  cancelAutomaticPairing?(workspaceId: string): Promise<void>;
  /** Explicitly end the displayed native request, never a concurrently replaced one. */
  restartAutomaticPairing?(
    workspaceId: string,
    input: { expectedLookupId: string }
  ): Promise<E2eeAutomaticPairingState>;
  pendingAutomaticPairing?(): Promise<E2eeAutomaticPairingReview[]>;
  /** Verifies a typed or scanned 128-bit pairing code against the announced request `id`:
   * the host fetches and authenticates the account pairing request under that code, and
   * it must name the announced workspace with the announced deadline. Refuses with
   * `pairing-code-mismatch` otherwise. Returns the review with its approvable
   * `workspaces`, so the person can deselect any before approving. A later code
   * replaces an earlier one until approval starts. */
  verifyAutomaticPairingCode?(
    id: string,
    pairingString: string
  ): Promise<E2eeAutomaticPairingReview>;
  /** Signs the verified request once, through the account pairing protocol. `workspaceIds`
   * narrows the verified review's `workspaces`; omitted, all of them are approved. The
   * request's own workspace is always included, ids outside the review are ignored, and
   * the first approval fixes the set for every retry. Answers with each workspace's
   * outcome, or `null` when the request ended elsewhere before anything was signed. */
  approveAutomaticPairing?(
    id: string,
    workspaceIds?: readonly string[]
  ): Promise<E2eeAccountPairingApproval | null>;
  declineAutomaticPairing?(id: string): Promise<void>;
}
