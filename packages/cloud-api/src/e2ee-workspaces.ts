/** Persisted workspace mode. Missing/unknown descriptors must fail closed. */
export type WorkspaceModeDescriptor =
  | { workspaceId: string; contentMode: 'plaintext'; contentModeVersion: 1 }
  | {
      workspaceId: string;
      contentMode: 'e2ee';
      contentModeVersion: 1;
      /** Canonical lowercase genesis hash; the crypto namespace is genesis-bound. */
      cryptoOrgId: string;
      genesisHash: string;
      /** This first integration only supports creation and ledger inspection. */
      activation: 'control-only';
    };

/**
 * Explicit compatibility admission for a live legacy row with no persisted mode
 * or E2EE evidence. This is not verified plaintext classification. A local genesis
 * pin must reject this admission; unknown/partial descriptors never use it.
 */
export type WorkspaceAdmissionDescriptor =
  | WorkspaceModeDescriptor
  | { workspaceId: string; admission: 'legacy-unclassified' };

/** Exact durable request: retries must preserve every field and original signed bytes. */
export type E2eeWorkspaceCreateRequest = {
  /** Expected authenticated account owning the prepared local identity; server checks equality. */
  accountId: string;
  name: string;
  slug: string;
  requestId: string;
  /** Canonical signed CBOR genesis, lowercase hexadecimal. Never secret key material. */
  genesisRecordHex: string;
  /** SHA-256 of the 32 raw credential bytes. */
  deviceCredentialHash: string;
  developerMode: true;
  /** Consent to a workspace that opens only after payment, used when no free slot is left. */
  paid?: true;
};

export type E2eeWorkspaceCreateResult = Extract<
  WorkspaceModeDescriptor,
  { contentMode: 'e2ee' }
> & {
  name: string;
  slug: string;
  /** Content stays refused until the owner completes a checkout. */
  checkoutPending?: true;
};

/** A server-advertised history boundary, not a trusted cryptographic checkpoint. */
export type E2eeLedgerTip = { headHash: string; length: number };

/** Lightweight, untrusted change hint. Fetch and verify original records before use. */
export type E2eeWorkspaceLedgerHead = {
  workspaceId: string;
  genesisHash: string;
  checkpoint: E2eeLedgerTip;
};

/** Records per page for a request that opts into neither `fromIndex` nor `limit` (legacy paging). */
export const E2EE_HISTORY_LEGACY_PAGE_RECORDS = 64;
/** Largest `limit`: one checkpoint interval (formats-v1 §4.7). */
export const E2EE_HISTORY_MAX_PAGE_RECORDS = 129;
/** Every history page also stays within this many raw record bytes (8 MiB). */
export const E2EE_HISTORY_MAX_PAGE_BYTES = 8_388_608;

/**
 * Signed-history read (specs/e2ee/snapshot-join.md). A request that sets `fromIndex` or
 * `limit` opts into position paging; the server encodes that mode into `nextCursor`, so a
 * continuation sending only `cursor` keeps the first page's mode (new readers still send
 * `limit` on every continuation). Only a request with neither field and no new-mode cursor
 * gets legacy pages of at most {@link E2EE_HISTORY_LEGACY_PAGE_RECORDS} records. A request in
 * the new paging mode from a revoked device credential is cut off at its first invalidating
 * record by default, with no opt-in field; the cutoff ends paging with a terminal `nextCursor`.
 */
export type E2eeWorkspaceHistoryRequest = {
  workspaceId: string;
  /** CLI identity supplements account authentication, never ledger authority. */
  cliToken?: string;
  credential?: string;
  /** Opaque nextCursor from the previous page; omit on the first page. A new-mode cursor pins
   * the first page's ledger head, so it alone continues paging; `checkpoint` is not required. */
  cursor?: string;
  /** Endpoint-independent position from an earlier response; mutually exclusive with cursor. */
  after?: string;
  /** Keep the first page's boundary unchanged on every subsequent page. */
  checkpoint?: E2eeLedgerTip;
  /** Zero-based record index to start from (`startIndex === fromIndex`); mutually exclusive with `cursor` and `after`. */
  fromIndex?: number;
  /** Record cap for this page, 1..{@link E2EE_HISTORY_MAX_PAGE_RECORDS}, still within {@link E2EE_HISTORY_MAX_PAGE_BYTES}. */
  limit?: number;
};

/** Raw records in ledger order. Verify against a locally pinned genesis before trusting. */
export type E2eeWorkspaceHistoryPage = {
  workspaceId: string;
  genesisHash: string;
  checkpoint: E2eeLedgerTip;
  startIndex: number;
  recordsHex: string[];
  /** Opaque position after the last returned record, also present at an empty suffix; usable as after at a newer endpoint. */
  position: string;
  /** null means every record through checkpoint.length has been returned. */
  nextCursor: string | null;
};

/** Largest raw snapshot chunk (formats-v1 §7.2). */
export const E2EE_SNAPSHOT_CHUNK_MAX_BYTES = 2_097_152;

/**
 * Checkpoint snapshot reads are streamed HTTP routes on the deployment's HTTP origin, not
 * RPC actions, so a client can bound the body while receiving it (specs/e2ee/snapshot-join.md).
 *
 * - `GET {origin}` + {@link e2eeSnapshotManifestPath}: the raw canonical CBOR `SnapshotManifestV7`.
 * - `GET {origin}` + {@link e2eeSnapshotChunkPath}: the raw bytes of chunk `chunkIndex`, at most
 *   {@link E2EE_SNAPSHOT_CHUNK_MAX_BYTES}.
 *
 * Both are addressed by `(workspaceId, stateDigest)` (64 lowercase hex characters) and are
 * immutable. Authentication: `Authorization: Bearer <account session token>`, plus
 * {@link E2EE_SNAPSHOT_CREDENTIAL_HEADER} for a bound device credential and
 * {@link E2EE_SNAPSHOT_CLI_TOKEN_HEADER} for a CLI token, as the RPC `credential` and `cliToken`
 * fields; the read rules are the Spec's (recovery devices and unjoined invitees are refused).
 * A `200` reply is `Content-Type: application/octet-stream` with an exact `Content-Length` and no
 * `Content-Encoding` (or `identity`); clients refuse a missing or over-budget length or any other
 * encoding before reading the body, and abort as soon as received bytes exceed the length.
 * `404` means the snapshot is not stored; other refusals return `application/json`
 * `{ "code": string }` within 1 KiB, `code` matching `[a-z0-9_-]{1,64}` (for example
 * `e2ee_device_revoked`). Browsers need CORS that allows `GET` and these request headers and
 * exposes `Content-Encoding`. The body is untrusted until it matches the manifest and the
 * checkpoint the client verified.
 */
export const e2eeSnapshotManifestPath = (workspaceId: string, stateDigest: string) =>
  `/e2ee/workspaces/${encodeURIComponent(workspaceId)}/snapshots/${encodeURIComponent(stateDigest)}/manifest`;
/** Path of one snapshot chunk; see {@link e2eeSnapshotManifestPath} for the route contract. */
export const e2eeSnapshotChunkPath = (
  workspaceId: string,
  stateDigest: string,
  chunkIndex: number
) =>
  `/e2ee/workspaces/${encodeURIComponent(workspaceId)}/snapshots/${encodeURIComponent(stateDigest)}/chunks/${chunkIndex}`;
/** Request header carrying a bound device credential on snapshot routes. */
export const E2EE_SNAPSHOT_CREDENTIAL_HEADER = 'x-lody-e2ee-credential';
/** Request header carrying a CLI token on snapshot routes. */
export const E2EE_SNAPSHOT_CLI_TOKEN_HEADER = 'x-lody-cli-token';

/** Minimal self-reported display data. Never identity or authorization evidence. */
export type E2eeDeviceProfile = {
  client: 'mobile' | 'desktop' | 'daemon' | 'web';
  name?: string;
  model?: string;
  os?: string;
  osVersion?: string;
  appVersion?: string;
};
export type E2eeDeviceProfileUpdate = {
  workspaceId: string;
  signingPublicKey: string;
  profile: E2eeDeviceProfile;
};

/** Account directory labels only; these never establish ledger membership or key trust. */
export type E2eeWorkspaceMemberProfilesRequest = { workspaceId: string };
export type E2eeWorkspaceMemberProfiles = {
  workspaceId: string;
  devices?: { signingPublicKey: string; profile: E2eeDeviceProfile }[];
  profiles: { cryptoUserId: string; name: string | null; image: string | null }[];
};

/** Bounded, ordered independent workspace results; an error never undoes a sibling CAS. */
export type E2eeWorkspaceBatchReply<A> = {
  items: Array<
    | { workspaceId: string; status: 'ok'; result: A }
    | { workspaceId: string; status: 'error'; code: string }
  >;
};
