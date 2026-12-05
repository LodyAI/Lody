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
};

export type E2eeWorkspaceCreateResult = Extract<
  WorkspaceModeDescriptor,
  { contentMode: 'e2ee' }
> & { name: string; slug: string };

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
 * gets legacy pages of at most {@link E2EE_HISTORY_LEGACY_PAGE_RECORDS} records.
 */
export type E2eeWorkspaceHistoryRequest = {
  workspaceId: string;
  /** CLI identity supplements account authentication, never ledger authority. */
  cliToken?: string;
  credential?: string;
  /** Opaque nextCursor from the previous page; omit on the first page. */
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

/** A checkpoint snapshot manifest, content-addressed by `(workspaceId, stateDigest)`. */
export type E2eeSnapshotManifestRequest = {
  workspaceId: string;
  /** 64 lowercase hex characters: the `stateDigest` of a tag 13 checkpoint record. */
  stateDigest: string;
  cliToken?: string;
  credential?: string;
};

/** Untrusted until the client checks `manifestHex` against the checkpoint it verified; null when absent. */
export type E2eeSnapshotManifestReply = {
  workspaceId: string;
  genesisHash: string;
  /** Untrusted echo; compare with `SnapshotManifestV7[1]`. */
  stateDigest: string;
  /** Untrusted locator hint (`129 * k`, `k >= 1`). */
  checkpointPosition: number;
  /** Canonical CBOR `SnapshotManifestV7`, lowercase hex. */
  manifestHex: string;
} | null;

/** One chunk of a checkpoint snapshot, content-addressed by `(workspaceId, stateDigest, chunkIndex)`. */
export type E2eeSnapshotChunkRequest = {
  workspaceId: string;
  /** 64 lowercase hex characters. */
  stateDigest: string;
  /** Zero-based, below the manifest's chunk count. */
  chunkIndex: number;
  cliToken?: string;
  credential?: string;
};

/** Untrusted until the chunk matches its manifest digest; null when absent. */
export type E2eeSnapshotChunkReply = {
  workspaceId: string;
  stateDigest: string;
  chunkIndex: number;
  /** Untrusted hint; the manifest decides. */
  totalChunks: number;
  /** RFC 4648 base64 of at most {@link E2EE_SNAPSHOT_CHUNK_MAX_BYTES} raw bytes. */
  chunkBase64: string;
} | null;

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
