import type { E2eeDeviceAccess } from './e2ee-device';

/** A member invitation (formats-v1 §18.1, `version: 2`), transferred with the email/link
 * independently of the relay. `endorser` is the inviting device's deviceId and `signature`
 * its composite control signature (`lody-e2ee/member-offer/v2`, 6,810 hex chars); only
 * approving clients verify it, against their own verified ledger. */
export type E2eeMemberOffer = {
  version: 2;
  workspaceId: string;
  genesisHash: string;
  /** Canonical genesis record. Shared links and previews omit it (formats-v1 §18.1); a
   * joining device takes it from the preview reply and checks it against `genesisHash`. */
  genesisRecordHex?: string;
  endorser: string;
  token: string;
  mode: 'email' | 'link';
  expiresAt: number;
  /** The inviter's latest verified checkpoint position: `0` or `129·k` (formats-v1 §18.1). */
  checkpointPosition: number;
  /** Record hash at `checkpointPosition`, lowercase hex; the genesis hash when it is `0`. */
  checkpointHash: string;
  /** Stripped from previews, invitation lists and links: only a request's own `offer`
   * carries it to approvers. */
  signature?: string;
};

/** A signed `join-evidence/v1` member join evidence plus its v2 P-384 device-credential binding (formats-v1 §18.1); never secret keys. */
export type E2eeMemberKeyPackage = {
  version: 2;
  evidenceHex: string;
  credentialHash: string;
  bindingSignature: string;
};

/** Registration, key delivery and local installation are independent states. */
export type E2eeMemberRequest = {
  id: string;
  workspaceId: string;
  accountId: string;
  keyPackageHex: string;
  signingPublicKey: string;
  requestId: string;
  source: 'email' | 'link';
  state: 'pending' | 'admitting' | 'committed' | 'rejected' | 'cancelled';
  expiresAt: number;
  /** The relay's copy of the invitation this request answered. Approvers trust it only
   * after verifying its endorsement signature; `source` is a display label. */
  offer: E2eeMemberOffer;
  /** Optional 64-hex HMAC-SHA256 authenticated by the invitation link's out-of-band #fragment secret. */
  requestMac?: string;
};

export type E2eeMemberRequests = {
  createInvitation: E2eeDeviceAccess & { offer: E2eeMemberOffer; email?: string };
  preview: { token: string };
  submit: { token: string; keyPackageHex: string; requestMac?: string };
  retire: { token: string; keyPackageHex: string; cancelPending?: boolean };
  pending: E2eeDeviceAccess;
  read: E2eeDeviceAccess & { requestId: string };
  reject: E2eeDeviceAccess & { requestId: string };
  revoke: E2eeDeviceAccess & { token: string };
  claim: { workspaceId: string; requestId: string };
};

export type E2eeMemberReplies = {
  createInvitation: { offer: E2eeMemberOffer };
  preview:
    | { status: 'unavailable' }
    | {
        status: 'available';
        workspaceName: string;
        workspaceSlug: string | null;
        offer: E2eeMemberOffer;
        /** The workspace's canonical genesis record (lowercase hex). Unverified relay data:
         * a joiner uses it only after its record hash equals the link's `genesisHash`. */
        genesisRecordHex?: string;
        recipientEmailMasked: string | null;
        matchesRecipient: boolean | null;
      };
  submit: E2eeMemberRequest;
  retire: { state: E2eeMemberRequest['state'] };
  pending: {
    /** Signature-free so clients that predate signed offers can still read the list.
     * Clients set `needsReissue` and `email` from `unsignedInvitations`. */
    invitations: (E2eeMemberOffer & { needsReissue?: true; email?: string })[];
    /** Email invitations created before offers were signed, with their address. Re-sending
     * one issues a signed replacement; they never qualify for automatic admission. */
    unsignedInvitations?: { token: string; email: string }[];
    items: (E2eeMemberRequest & {
      applicantName: string;
      applicantEmail: string;
      /** The relay would refuse this admission for the free plan's member limit. A hint
       * for the approver, never authority; absent when the relay does not say. */
      memberLimitReached?: boolean;
    })[];
    hasMore: boolean;
    seatPreview: import('./index').SeatInvitePreview;
  };
  read: E2eeMemberRequest;
  reject: { state: 'rejected' };
  revoke: { revoked: true };
  claim: E2eeMemberRequest;
};

/** Authenticated navigation/profile projection, never a content-access credential. */
export type E2eeMemberWorkspace = {
  id: string;
  name: string;
  slug: string;
  contentMode: 'e2ee';
  contentModeVersion: number;
  cryptoOrgId: string;
  genesisHash: string;
  /** Unverified server hint for this account's ledger membershipId (32 hex chars); approver verifies it. */
  membershipId?: string;
  role: 'owner' | 'admin' | 'member' | 'guest';
  members: Array<{
    id: string;
    userId: string;
    role: string;
    user: { id: string; name: string; email: string; image?: string };
  }>;
};
