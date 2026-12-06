import { Effect, Exit, Result, Semaphore } from 'effect';
import type {
  E2eeAccountPairingReplies,
  E2eeAccountPairingRequests,
  E2eeDeviceAccess,
  E2eeAccountPairingMailboxPreview,
  E2eeWorkspaceHistoryPage,
} from '@lody/cloud-api';
import {
  PAIRING_REQUEST_MAX_LIFETIME_MS,
  decodeRecord,
  deviceIdHex,
  hasVerifiedRecordHash,
  verifyDeviceEvidence,
  type LedgerView,
  checkPairingRequestLifetime,
  decodePairingApproval,
  decodePairingRequest,
  derivePairingKeys,
  disposePairingKeys,
  encodePairingApproval,
  encodePairingRequest,
  encodePairingSecret,
  formatPairingString,
  hashRecordBytes,
  evidenceKeyBundle,
  deviceIdOf,
  possessionDigestOf,
  pairingApprovalTag,
  pairingRequestDigest,
  pairingRequestTag,
  parsePairingString,
  verifyPairingApprovalTag,
  verifyPairingRequestTag,
  type PairingApproval,
  type PairingKeys,
  type PairingRequest,
  type PairingRequestRow,
} from '@lody/e2ee-core/protocol';
import { fromHex, toHex } from './bytes';

/**
 * Account-wide personal device pairing, shared by every host (foundations Spec,
 * "Account-wide personal device pairing"). The relay is untrusted: every request
 * and approval is authenticated with tags keyed from the pairing secret, the
 * expiry is checked against this device's clock, and terminal states are local.
 *
 * - The pairing secret never touches disk. A restart loses it, which ends that
 *   request locally; a used or finished lookup ID is recorded and never reused.
 * - The approver journals each workspace's exact signed admission before any
 *   network step and retries those bytes; it never signs a workspace twice.
 * - The request tag is verified again immediately before every signature, and the
 *   new device verifies the approval tag before installing anything.
 */

const hex = toHex;
const raw = fromHex;
const WORKSPACE_CONCURRENCY = 4;
/** The new device's deviceId, from the row's evidence (validated on decode); key delivery names it. */
const rowDeviceId = (row: PairingRequestRow): Uint8Array =>
  deviceIdOf(Result.getOrThrow(evidenceKeyBundle(row.possessionEvidence)));
/**
 * The approver journal key of a row: its deviceId followed by its `possessionDigest`.
 * Evidence signatures are randomized, so a later request for the same keys carries new
 * evidence and needs its own admission; a journaled record is only ever resubmitted
 * with the exact evidence its digest binds.
 */
const rowAdmissionKey = (row: PairingRequestRow): Uint8Array => {
  const id = deviceIdOf(Result.getOrThrow(evidenceKeyBundle(row.possessionEvidence)));
  const digest = possessionDigestOf(row.possessionEvidence).toBytes();
  const key = new Uint8Array(id.length + digest.length);
  key.set(id);
  key.set(digest, id.length);
  return key;
};

/**
 * The hash an approval row binds for each admitted workspace, and that the new device
 * looks up in its verified ledger before installing (formats-v1 §17.2
 * `admissionRecordHash`). Approver and requester share this one definition, so the
 * ledger's record hash changes in one place.
 */
export const admissionRecordHash = (record: Uint8Array): Uint8Array =>
  hashRecordBytes(record).toBytes();

/**
 * The admission still in force for the device a new request row names, for delivering it
 * again instead of signing a second one (an expired or replaced request for keys already
 * admitted). The row's `possess/v3` evidence must verify for the membership of `signer`,
 * this approving personal device. Returns the original personal tag 4 from `records` whose
 * hash is on the verified chain and whose device is still a current personal device of
 * that membership, or `null` when the device is not admitted (the caller signs anew).
 */
export const originalAccountAdmission = (input: {
  readonly view: LedgerView;
  readonly signer: Uint8Array;
  readonly possessionEvidence: Uint8Array;
  readonly records: Iterable<Uint8Array>;
}): Result.Result<Uint8Array | null, unknown> =>
  Result.gen(function* () {
    const state = input.view.inspectState();
    const own = state.devices.get(deviceIdHex(input.signer));
    if (own?.kind !== 'personal') return yield* Result.fail(fail('invalid-input'));
    const evidence = new Uint8Array(input.possessionEvidence);
    const keyBundle = yield* evidenceKeyBundle(evidence);
    yield* verifyDeviceEvidence(evidence, {
      genesis: input.view.genesis,
      targetMembershipId: own.membershipId,
      kind: 'personal',
      keyBundle,
      possessionDigest: possessionDigestOf(evidence),
    });
    const target = deviceIdHex(deviceIdOf(keyBundle));
    const device = state.devices.get(target);
    if (device?.kind !== 'personal' || !device.membershipId.equals(own.membershipId)) return null;
    for (const record of input.records) {
      const decoded = decodeRecord(record);
      if (
        Result.isSuccess(decoded) &&
        decoded.success.body.type === 'ordinary' &&
        decoded.success.body.operation.type === 'admitDevice' &&
        decoded.success.body.operation.kind === 'personal' &&
        deviceIdHex(deviceIdOf(decoded.success.body.operation.keyBundle)) === target &&
        Result.getOrElse(hasVerifiedRecordHash(input.view, hashRecordBytes(record)), () => false)
      )
        return new Uint8Array(record);
    }
    return null;
  });

/** Journal request id of an admission delivered again rather than signed: it is never appended. */
const ORIGINAL_REQUEST_PREFIX = 'account-device-original-';
/** The signer of a journaled admission, which an approval row names; a record this host
 * signed and cannot decode is never published, so its own deviceId stands. */
const approverOf = (record: Uint8Array, self: Uint8Array): Uint8Array => {
  const decoded = decodeRecord(record);
  return Result.isSuccess(decoded) && decoded.success.body.type === 'ordinary'
    ? decoded.success.body.signer.toBytes()
    : self;
};

/** One admission an approval publishes, from the approver's journal. */
export interface PairingApprovalAdmission {
  readonly genesis: Uint8Array;
  /** The approving device's deviceId in this workspace. */
  readonly approver: Uint8Array;
  /** The exact admission record this device appended. */
  readonly record: Uint8Array;
}

/**
 * The approval the pairing secret's MAC covers (formats-v1 §17.2): the request digest,
 * the approving device named by the first row in ascending genesis order, and per
 * workspace its genesis and the `admissionRecordHash` of the exact record appended, so
 * the new device accepts only that record from verified history. Every field the tag
 * binds is chosen here; rows are sorted by genesis whatever the input order.
 */
export const pairingApprovalOf = (
  requestDigest: Uint8Array,
  admissions: readonly PairingApprovalAdmission[]
): PairingApproval => {
  const sorted = [...admissions].sort((a, b) => (hex(a.genesis) < hex(b.genesis) ? -1 : 1));
  return {
    requestDigest,
    approverDeviceId: sorted[0]!.approver,
    rows: sorted.map((item) => ({
      genesis: item.genesis,
      admissionRecordHash: admissionRecordHash(item.record),
    })),
  };
};
/** Default bound on waiting for first key delivery attempts before publishing. */
const FIRST_KEY_DELIVERY_WAIT_MS = 400;
/** Typed refusals the UI explains (`@lody/platform` `E2eeAccountPairingErrorCode`). */
export type AccountPairingRefusal =
  | 'pairing-tampered'
  | 'pairing-expired'
  | 'pairing-used'
  | 'pairing-elsewhere';
const fail = (code: AccountPairingRefusal | 'invalid-input' | 'storage' | 'corrupt' | 'network') =>
  Object.assign(new Error(`e2ee_${code}`), { code });
const isUpgradeRequiredFailure = (error: unknown): boolean => {
  if (error instanceof Error && error.message.includes('upgrade-required')) return true;
  const code =
    error && typeof error === 'object' && 'code' in error
      ? (error as { code: unknown }).code
      : null;
  return code === 'upgrade-required' || code === 'e2ee_upgrade-required';
};
const isTerminalInstallFailure = (error: unknown): boolean => {
  if (
    error instanceof Error &&
    (error.message === 'e2ee_device_revoked' || error.message === 'e2ee_member_removed')
  )
    return true;
  const code =
    error && typeof error === 'object' && 'code' in error
      ? (error as { code: unknown }).code
      : null;
  return code === 'revoked' || code === 'e2ee_device_revoked' || code === 'e2ee_member_removed';
};

/** Failures that refuse the whole approval rather than one workspace: the signed-in
 * account changed, the request was tampered with, or it expired. Shared by every
 * per-workspace step so refresh and signing classify the same way. */
const refusesApproval = (error: unknown) => {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? (error as { code: unknown }).code
      : null;
  return (
    code === 'account_mismatch' ||
    code === 'pairing-tampered' ||
    code === 'pairing-expired' ||
    (error instanceof Error && /\be2ee_account_mismatch\b/.test(error.message))
  );
};
function fromResult<A>(
  result: Result.Result<A, unknown>,
  code: Parameters<typeof fail>[0]
): Effect.Effect<A, Error> {
  return Result.isSuccess(result) ? Effect.succeed(result.success) : Effect.fail(fail(code));
}

/** Relay calls (`e2eeAccountPairing`); the desktop cloud client implements them. */
export interface AccountPairingRelay {
  submit(
    input: E2eeAccountPairingRequests['submit']
  ): Effect.Effect<E2eeAccountPairingReplies['submit'], unknown>;
  read(lookupId: string): Effect.Effect<E2eeAccountPairingReplies['read'], unknown>;
  decline(requestId: string): Effect.Effect<unknown, unknown>;
  publish(input: E2eeAccountPairingRequests['publish']): Effect.Effect<unknown, unknown>;
  claim(lookupId: string): Effect.Effect<E2eeAccountPairingReplies['claim'], unknown>;
}

/** Narrowing hints so an approver only opens workspaces the authenticated request names. */
export interface AccountPairingApproverFilter {
  readonly geneses?: ReadonlySet<string>;
  readonly workspaceIds?: ReadonlySet<string>;
}

/** Narrows the requester's listing to the workspaces one step can use, so a single
 * workspace request or a retained request does not open the account's other ones. An
 * implementation may ignore it: the workflow still selects by request rows. Lowercase hex. */
export interface AccountPairingRequesterFilter {
  readonly workspaceId?: string;
  readonly geneses?: ReadonlySet<string>;
  readonly includeJoined?: boolean;
}

/** Independent local settlements for one account-wide transport round. */
export interface AccountPairingApproverBatch {
  refresh(
    workspaces: readonly AccountPairingApproverWorkspace[]
  ): Effect.Effect<ReadonlyMap<string, Result.Result<void, unknown>>, unknown>;
  append(
    items: readonly {
      workspace: AccountPairingApproverWorkspace;
      requestId: string;
      record: Uint8Array;
      credentialHash: Uint8Array;
      /** The row's exact possession evidence, submitted with the admission. */
      evidence: Uint8Array;
    }[]
  ): Effect.Effect<ReadonlyMap<string, Result.Result<void, unknown>>, unknown>;
}

/** One workspace where this device is an active personal device. */
export interface AccountPairingApproverWorkspace {
  /** Snapshot of this host's verified boundary, used only for an equality skip. */
  readonly checkpoint?: { headHash: string; length: number; position?: string };
  /** Ingest through the existing verifier/feed; never trust transport checkpoints. */
  ingestHistory?(page: E2eeWorkspaceHistoryPage): Effect.Effect<void, unknown>;
  /** Settles an original against the locally verified ledger without a network read. */
  settleAppend?(record: Uint8Array): Effect.Effect<void, unknown>;
  readonly batch?: AccountPairingApproverBatch;
  /** Retains and authenticates the original envelope locally, without network. */
  prepareDelivery?(
    /** The new device's deviceId. */
    recipient: Uint8Array,
    requestId: string
  ): Effect.Effect<{ id: string; frameHex: string } | null, unknown>;
  /** Records the relay's successful inline delivery for status display. */
  delivered?(recipient: Uint8Array, requestId: string): Effect.Effect<void, unknown>;
  readonly workspaceId: string;
  readonly name: string;
  readonly genesis: Uint8Array;
  /** This device's deviceId in the workspace; it signs the admission record. */
  readonly deviceId: Uint8Array;
  /** Optional network step before signing: pull the verified ledger forward. The
   * request's tag and expiry are checked again after it, before any signature. */
  refresh?(): Effect.Effect<void, unknown>;
  /** Verifies the row's `possess/v3` evidence against this device's membership, then
   * prepares and signs one personal `AdmitDevice` for it against the latest verified
   * ledger. No network; the caller journals the result before using it. */
  sign(row: PairingRequestRow): Effect.Effect<{ requestId: string; record: Uint8Array }, unknown>;
  /** The admission still in force for the row's device in this device's verified ledger
   * ({@link originalAccountAdmission}), after verifying the row's evidence; `null` when
   * the device is not admitted. An approval delivers it again instead of signing. */
  original?(row: PairingRequestRow): Effect.Effect<Uint8Array | null, unknown>;
  /** Appends the exact journaled original with the row's exact evidence, bound to the
   * new device's credential hash, then refreshes the verified ledger. Repeating it is
   * safe and never re-signs. */
  append(
    requestId: string,
    record: Uint8Array,
    credentialHash: Uint8Array,
    evidence: Uint8Array
  ): Effect.Effect<void, unknown>;
  /** Device access for the relay; it never leaves the main process. */
  access(): Effect.Effect<E2eeDeviceAccess, unknown>;
  /** Ends the workflow's use of this workspace when the operation finishes. */
  release?(): Effect.Effect<void, unknown>;
  /** Starts the existing current-epoch key distribution for the device whose admission
   * `append` just confirmed in the verified ledger. It only schedules owned background
   * work and returns at once: delivery never holds or undoes the approval. It may return
   * a handle that completes when the first delivery attempt ends, however it ends (never
   * after a retry backoff); the approval waits on it, bounded, before publishing, so the
   * new device's first activation finds its key. Waiting never interrupts the delivery. */
  deliverKeys?(
    /** The new device's deviceId, which envelopes name (formats-v1 §13). */
    deviceId: Uint8Array,
    requestId: string
  ): Effect.Effect<Effect.Effect<void, never> | void, unknown>;
}

/** One encrypted workspace of the account on the new device. */
export interface AccountPairingRequesterWorkspace {
  readonly workspaceId: string;
  readonly name: string;
  readonly genesis: Uint8Array;
  /** The retained identity for this workspace, created once and reused by every
   * later request; never replaced here. */
  identity(): Effect.Effect<Omit<PairingRequestRow, 'genesis'>, unknown>;
  /** Installs from the workspace's verified history once it contains the approved
   * admission record (formats-v1 §17.2) and that record admits exactly `requested`, this
   * request's row for the workspace; relay hints are untrusted indexes only. */
  acceptHistory(
    admissionRecordHash: Uint8Array,
    requested: Omit<PairingRequestRow, 'genesis'>,
    hints?: { admissionRecordHex?: string; mailboxPreview?: E2eeAccountPairingMailboxPreview }
  ): Effect.Effect<void, unknown>;
  /** The deviceId that signed the admission record with this hash in the workspace's
   * verified history; fails when the history holds no such ordinary record. The new
   * device requires it to equal the approval's `approverDeviceId` for the first row. */
  admissionSigner(admissionRecordHash: Uint8Array): Effect.Effect<Uint8Array, unknown>;
  verifyActiveAdmission?(
    admissionRecordHash: Uint8Array,
    requested: Omit<PairingRequestRow, 'genesis'>
  ): Effect.Effect<boolean, unknown>;
  /** Prefetch required full-history rows in one transport round before acceptance. */
  prepareHistoryBatch?(workspaceIds: readonly string[]): Effect.Effect<void, unknown>;
  isLocallyJoined?(): Effect.Effect<boolean, unknown>;
}

type Terminal = 'approved' | 'declined' | 'expired' | 'cancelled';
type RequestRow = {
  lookup_id: string;
  request: Uint8Array;
  request_tag: string;
  expires_at: number;
  direction: string;
};
type AdmissionRow = {
  workspace_id: string;
  signing_key: string;
  genesis: string;
  lookup_id: string;
  request_id: string;
  record: Uint8Array;
};

/** One durable request of this device, exactly as first created. */
export interface AccountPairingRequestRecord {
  readonly lookupId: string;
  readonly request: Uint8Array;
  readonly requestTag: string;
  readonly direction: string;
  readonly expiresAt: number;
}
/** One journaled admission, keyed by workspace and the admission key: the new device's
 * deviceId followed by the row evidence's `possessionDigest` (128 hex characters). */
export interface AccountPairingAdmissionRecord {
  readonly workspaceId: string;
  readonly signingKey: string;
  readonly genesis: string;
  readonly lookupId: string;
  readonly requestId: string;
  readonly record: Uint8Array;
}
export type AccountPairingTerminal = Terminal;

/**
 * Durable, account-scoped pairing state. It holds no secret and no private key.
 * Every write is idempotent where stated, and each method commits before it
 * resolves. Hosts implement it over their own storage (SQLite, IndexedDB).
 */
export interface AccountPairingStore {
  /** The first terminal state recorded for a lookup ID, if any. */
  terminal(lookupId: string): Effect.Effect<AccountPairingTerminal | null, unknown>;
  /** Records a terminal state; an existing one is kept (first wins). */
  settle(
    lookupId: string,
    role: 'requester' | 'approver',
    state: AccountPairingTerminal,
    at: number
  ): Effect.Effect<void, unknown>;
  isUpgradeHalted?(lookupId: string): Effect.Effect<boolean, unknown>;
  recordUpgradeHalt?(lookupId: string, at: number): Effect.Effect<void, unknown>;
  recordUpgradeHaltWithEntries?(
    lookupId: string,
    at: number,
    entries: readonly { lookupId: string; workspaceId: string }[]
  ): Effect.Effect<void, unknown>;
  /** This device's most recently created request. */
  latestRequest(): Effect.Effect<AccountPairingRequestRecord | null, unknown>;
  hasRequest(lookupId: string): Effect.Effect<boolean, unknown>;
  /** Fails if the lookup ID already exists. */
  insertRequest(record: AccountPairingRequestRecord): Effect.Effect<void, unknown>;
  joined(lookupId: string): Effect.Effect<ReadonlySet<string>, unknown>;
  addJoined(lookupId: string, workspaceId: string): Effect.Effect<void, unknown>;
  addJoinedBatch?(
    entries: readonly { lookupId: string; workspaceId: string }[]
  ): Effect.Effect<void, unknown>;
  /** The approver's retained copy of the request it authenticated. */
  approvedRequest(
    lookupId: string
  ): Effect.Effect<{ request: Uint8Array; requestTag: string } | null, unknown>;
  /** First copy wins. */
  putApprovedRequest(
    lookupId: string,
    request: Uint8Array,
    requestTag: string
  ): Effect.Effect<void, unknown>;
  admission(
    workspaceId: string,
    signingKey: string
  ): Effect.Effect<AccountPairingAdmissionRecord | null, unknown>;
  /** Fails if this workspace and signing key already have an admission. */
  insertAdmission(record: AccountPairingAdmissionRecord): Effect.Effect<void, unknown>;
  /** Deletes only that exact admission original. */
  deleteAdmission(
    workspaceId: string,
    signingKey: string,
    requestId: string
  ): Effect.Effect<void, unknown>;
  admissionCount(lookupId: string): Effect.Effect<number, unknown>;
}

export interface AccountPairingState {
  /** Public identity for hosts with exact-ID cancellation support. */
  lookupId?: string;
  direction: 'requester-shows' | 'approver-shows';
  pairingString: string | null;
  expiresAt: number;
  status: 'waiting' | 'joined' | 'declined' | 'expired' | 'upgrade-required';
  workspaces: {
    workspaceId: string;
    name: string;
    state: 'pending' | 'joined' | 'blocked';
    approval: 'waiting' | 'approved' | 'omitted';
    upgradeRequired?: boolean;
  }[];
}
export interface AccountPairingPreview {
  requestId: string;
  deviceName: string;
  approximateLocation: string | null;
  requestedAt: number;
  expiresAt: number;
  workspaces: { workspaceId: string; name: string }[];
  unavailable: { workspaceId: string; name: string }[];
}
export interface AccountPairingApproval {
  workspaces: {
    workspaceId: string;
    outcome: 'admitted' | 'awaiting-delivery' | 'not-admitted';
  }[];
}

export function makeAccountPairing(input: {
  store: AccountPairingStore;
  account: string;
  deviceName: string;
  relay: AccountPairingRelay;
  approverWorkspaces: (
    filter?: AccountPairingApproverFilter
  ) => Effect.Effect<readonly AccountPairingApproverWorkspace[], unknown>;
  requesterWorkspaces: (
    hints?: readonly { workspaceId: string; name: string; genesisHash: string }[],
    filter?: AccountPairingRequesterFilter
  ) => Effect.Effect<readonly AccountPairingRequesterWorkspace[], unknown>;
  locallyJoinedWorkspaces?: (
    geneses: ReadonlySet<string>
  ) => Effect.Effect<readonly { workspaceId: string; genesisHex: string }[], unknown>;
  now?: () => number;
  random?: (size: number) => Uint8Array;
  /** Local diagnostics for isolated failures; causes never reach the caller. */
  diagnostics?: (tag: string, error: unknown) => void;
  /** Longest wait for the first key delivery attempts before publishing an approval. */
  firstKeyDeliveryWaitMs?: number;
}) {
  const { store, relay } = input;
  const now = input.now ?? Date.now;
  const random =
    input.random ?? ((size: number) => globalThis.crypto.getRandomValues(new Uint8Array(size)));
  const rememberDesktopE2eeFailure = input.diagnostics ?? (() => {});
  const firstKeyDeliveryWaitMs = input.firstKeyDeliveryWaitMs ?? FIRST_KEY_DELIVERY_WAIT_MS;
  /** Store failures surface as `storage` unless they carry a typed code. */
  const sql = <A>(work: Effect.Effect<A, unknown>): Effect.Effect<A, Error> =>
    Effect.mapError(work, (error) => {
      rememberDesktopE2eeFailure('account-pairing-store', error);
      return error instanceof Error && 'code' in error ? error : fail('storage');
    });
  const toRequestRow = (record: AccountPairingRequestRecord): RequestRow => ({
    lookup_id: record.lookupId,
    request: record.request,
    request_tag: record.requestTag,
    direction: record.direction,
    expires_at: record.expiresAt,
  });
  const toAdmissionRow = (record: AccountPairingAdmissionRecord): AdmissionRow => ({
    workspace_id: record.workspaceId,
    signing_key: record.signingKey,
    genesis: record.genesis,
    lookup_id: record.lookupId,
    request_id: record.requestId,
    record: record.record,
  });
  /** Secrets of this device's own open requests, in memory only. */
  const secrets = new Map<string, Uint8Array>();
  // A lost IPC response may repeat a completed call. This receipt returns only the
  // exact result; it never revives a used secret or executes signing again.
  const completedApprovals = new Map<
    string,
    { requestId: string; scope: string; expiresAt: number; result: AccountPairingApproval }
  >();
  /** Workspaces whose last install attempt found an unrelated unfinished
   * per-workspace pairing on this device; recomputed on every poll. */
  const blocked = new Map<string, Set<string>>();
  const permanentlyFailed = new Map<string, Set<string>>();
  /** Per request: whether a verified approval arrived, and the genesis set it covers.
   * Kept across polls so a later failed claim never forgets an approval already seen. */
  const coverage = new Map<string, { seen: boolean; approved: Set<string> }>();
  /** Verified first-row admission signers per request, keyed by
   * `(requestDigest, firstRow.genesis, firstRow.admissionRecordHash)` -> signer hex.
   * The first workspace leaves the requester list once it joins, so a later full
   * approval `[A, B]` after a partial `[A]` still verifies `approverDeviceId`
   * against the cached signer. In memory, like the request secret it depends on. */
  const verifiedSigners = new Map<string, Map<string, string>>();
  /** Each workspace this device listed for pairing, by genesis. A workspace that
   * joined needs no pairing afterwards and leaves the requester list, while the
   * request still names it. */
  const listedByGenesis = new Map<string, { workspaceId: string; name: string }>();
  const requesterWorkspaces = (
    hints?: readonly { workspaceId: string; name: string; genesisHash: string }[],
    filter?: AccountPairingRequesterFilter
  ) =>
    Effect.tap(input.requesterWorkspaces(hints, filter), (workspaces) =>
      Effect.sync(() => {
        for (const workspace of workspaces)
          listedByGenesis.set(hex(workspace.genesis), {
            workspaceId: workspace.workspaceId,
            name: workspace.name,
          });
      })
    );
  /** One pairing operation at a time, so sign-then-journal and accept stay atomic. */
  const serial = Semaphore.makeUnsafe(1);
  /** A parsed code is wiped however the work ends, including failure and interruption. */
  const usingCode = <A, E, R>(code: string, use: (secret: Uint8Array) => Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(parseCode(code), use, (secret) => Effect.sync(() => secret.fill(0)));

  const WORKSPACE_HALT_SCOPE = 'upgrade-halt:workspace';
  const parseHaltEntries = (entries: ReadonlySet<string>) => {
    const byGenesis = new Map<string, string>();
    const byWorkspaceId = new Map<string, string>();
    for (const entry of entries) {
      if (entry.startsWith('halt:') && entry.length > 70 && entry[69] === ':') {
        const genesisHex = entry.slice(5, 69);
        const wsId = entry.slice(70);
        byGenesis.set(genesisHex, wsId);
        byWorkspaceId.set(wsId, genesisHex);
      }
    }
    return { byGenesis, byWorkspaceId };
  };
  const inMemoryWorkspaceHalts = new Map<string, string>();
  const pendingHaltWrites = new Map<string, Map<string, string>>();
  const persistedWorkspaceHalts = () =>
    Effect.map(sql(store.joined(WORKSPACE_HALT_SCOPE)), (entries) => {
      const parsed = parseHaltEntries(entries);
      for (const [genesisHex, wsId] of inMemoryWorkspaceHalts) {
        if (!parsed.byGenesis.has(genesisHex)) parsed.byGenesis.set(genesisHex, wsId);
        if (!parsed.byWorkspaceId.has(wsId)) parsed.byWorkspaceId.set(wsId, genesisHex);
      }
      return parsed;
    });
  const addJoinedAll = (entries: readonly { lookupId: string; workspaceId: string }[]) =>
    entries.length === 0
      ? Effect.void
      : store.addJoinedBatch
        ? sql(store.addJoinedBatch(entries))
        : Effect.forEach(entries, ({ lookupId, workspaceId }) =>
            sql(store.addJoined(lookupId, workspaceId))
          ).pipe(Effect.asVoid);
  const pendingJoinedWrites = new Map<string, Map<string, string>>();
  const pendingVerifyDone = new Map<string, Set<string>>();
  const upgradeHalted = new Set<string>();
  const flushPendingVerifyDone = (lookupId?: string) =>
    Effect.gen(function* () {
      const joinedTargets = lookupId
        ? pendingJoinedWrites.has(lookupId)
          ? [[lookupId, pendingJoinedWrites.get(lookupId)!] as const]
          : []
        : [...pendingJoinedWrites.entries()];
      for (const [id, pending] of joinedTargets) {
        for (const [genesisHex, wsId] of [...pending.entries()]) {
          const w1 = yield* Effect.result(
            sql(store.addJoined(id, `genesis:${genesisHex}:${wsId}`))
          );
          if (Result.isFailure(w1)) continue;
          const w2 = yield* Effect.result(sql(store.addJoined(id, wsId)));
          if (Result.isSuccess(w2)) pending.delete(genesisHex);
        }
        if (pending.size === 0) pendingJoinedWrites.delete(id);
      }
      const targets = lookupId
        ? pendingVerifyDone.has(lookupId)
          ? [[lookupId, pendingVerifyDone.get(lookupId)!] as const]
          : []
        : [...pendingVerifyDone.entries()];
      for (const [id, rounds] of targets) {
        if (pendingJoinedWrites.has(id)) continue;
        for (const round of [...rounds]) {
          const res = yield* Effect.result(sql(store.addJoined(id, `verify:done:${round}`)));
          if (Result.isSuccess(res)) rounds.delete(round);
        }
        if (rounds.size === 0) pendingVerifyDone.delete(id);
      }
    });
  const markVerifyDone = (lookupId: string, round: string) =>
    Effect.gen(function* () {
      const rounds = pendingVerifyDone.get(lookupId) ?? new Set<string>();
      rounds.add(round);
      pendingVerifyDone.set(lookupId, rounds);
      yield* sql(store.addJoined(lookupId, `verify:done:${round}`));
      rounds.delete(round);
      if (rounds.size === 0) pendingVerifyDone.delete(lookupId);
    });
  const markHaltedInMemory = (lookupId: string) => {
    upgradeHalted.add(lookupId);
    secrets.get(lookupId)?.fill(0);
    secrets.delete(lookupId);
    permanentlyFailed.delete(lookupId);
    verifiedSigners.delete(lookupId);
  };
  const haltEntriesFor = (lookupId: string, pending: ReadonlyMap<string, string>) => [
    ...[...pending.entries()].map(([genesisHex, wsId]) => ({
      lookupId: WORKSPACE_HALT_SCOPE,
      workspaceId: `halt:${genesisHex}:${wsId}`,
    })),
    ...[...pending.entries()].map(([genesisHex, wsId]) => ({
      lookupId,
      workspaceId: `halt:${genesisHex}:${wsId}`,
    })),
  ];
  const writeHaltAtomically = (lookupId: string, pending: ReadonlyMap<string, string>) =>
    Effect.gen(function* () {
      const entries = haltEntriesFor(lookupId, pending);
      if (store.recordUpgradeHaltWithEntries) {
        yield* sql(store.recordUpgradeHaltWithEntries(lookupId, now(), entries));
        return;
      }
      const haltFlagResult = yield* Effect.result(
        store.recordUpgradeHalt ? sql(store.recordUpgradeHalt(lookupId, now())) : Effect.void
      );
      const batchResult = yield* Effect.result(addJoinedAll(entries));
      if (Result.isFailure(batchResult)) return yield* Effect.fail(batchResult.failure);
      if (Result.isFailure(haltFlagResult)) return yield* Effect.fail(haltFlagResult.failure);
    });
  const flushPendingHaltWrites = (lookupId?: string) =>
    Effect.gen(function* () {
      const targets = lookupId
        ? pendingHaltWrites.has(lookupId)
          ? [[lookupId, pendingHaltWrites.get(lookupId)!] as const]
          : []
        : [...pendingHaltWrites.entries()];
      for (const [id, pending] of targets) {
        const result = yield* Effect.result(writeHaltAtomically(id, pending));
        if (Result.isSuccess(result)) pendingHaltWrites.delete(id);
      }
    });
  const persistHaltBatch = (
    lookupId: string,
    workspaces: readonly AccountPairingRequesterWorkspace[]
  ) =>
    Effect.gen(function* () {
      const pending = pendingHaltWrites.get(lookupId) ?? new Map<string, string>();
      for (const workspace of workspaces) {
        const genesisHex = hex(workspace.genesis);
        pending.set(genesisHex, workspace.workspaceId);
        inMemoryWorkspaceHalts.set(genesisHex, workspace.workspaceId);
      }
      pendingHaltWrites.set(lookupId, pending);
      markHaltedInMemory(lookupId);
      yield* writeHaltAtomically(lookupId, pending);
      pendingHaltWrites.delete(lookupId);
    });
  type PendingVerifyItem = {
    kind: 'signer' | 'accept';
    round: string;
    genesisHex: string;
    admissionRecordHashHex: string;
    workspaceId: string;
  };
  const parseUnfinishedVerifications = (lookupId: string, entries: ReadonlySet<string>) => {
    const done = new Set<string>(pendingVerifyDone.get(lookupId) ?? []);
    const haltedGeneses = parseHaltEntries(entries).byGenesis;
    const joinedGeneses = new Set<string>();
    const started: PendingVerifyItem[] = [];
    for (const entry of entries) {
      if (entry.startsWith('verify:done:')) {
        done.add(entry.slice(12));
      } else if (entry.startsWith('genesis:') && entry.length > 73 && entry[72] === ':') {
        joinedGeneses.add(entry.slice(8, 72));
      } else if (entry.startsWith('verify:signer:') || entry.startsWith('verify:accept:')) {
        const kind = entry.startsWith('verify:signer:') ? ('signer' as const) : ('accept' as const);
        const rest = entry.slice(14);
        const firstColon = rest.indexOf(':');
        if (firstColon === -1) continue;
        const round = rest.slice(0, firstColon);
        const tail = rest.slice(firstColon + 1);
        if (tail.length > 130 && tail[64] === ':' && tail[129] === ':') {
          started.push({
            kind,
            round,
            genesisHex: tail.slice(0, 64),
            admissionRecordHashHex: tail.slice(65, 129),
            workspaceId: tail.slice(130),
          });
        }
      }
    }
    const items = started.filter(
      (item) =>
        !done.has(item.round) &&
        !done.has(`${item.round}:${item.genesisHex}`) &&
        !haltedGeneses.has(item.genesisHex) &&
        !joinedGeneses.has(item.genesisHex) &&
        !entries.has(item.workspaceId)
    );
    const byGenesis = new Map<string, string>();
    for (const item of items) byGenesis.set(item.genesisHex, item.workspaceId);
    return { hasAny: items.length > 0, items, byGenesis };
  };
  const nextVerifyKey = (entries: ReadonlySet<string>) => {
    const rounds = new Set<string>();
    for (const entry of entries) {
      if (entry.startsWith('verify:signer:') || entry.startsWith('verify:accept:')) {
        const rest = entry.slice(14);
        const colon = rest.indexOf(':');
        rounds.add(colon === -1 ? rest : rest.slice(0, colon));
      }
    }
    return String(rounds.size);
  };
  const reverifyUnfinished = (
    row: RequestRow,
    reverifyOptions?: { readOnly?: boolean; requireAllResolved?: boolean }
  ) =>
    Effect.gen(function* () {
      const entries = yield* sql(joinedSet(row.lookup_id));
      if (
        parseHaltEntries(entries).byGenesis.size === 0 &&
        store.isUpgradeHalted &&
        (yield* sql(store.isUpgradeHalted(row.lookup_id)))
      ) {
        return;
      }
      const unfinished = parseUnfinishedVerifications(row.lookup_id, entries);
      if (!unfinished.hasAny) return;
      const decoded = decodePairingRequest(row.request);
      if (Result.isFailure(decoded)) return;
      const geneses = new Set(unfinished.items.map((item) => item.genesisHex));
      const walHints = unfinished.items.map((item) => ({
        workspaceId: item.workspaceId,
        name: item.workspaceId,
        genesisHash: item.genesisHex,
      }));
      const workspaces = yield* requesterWorkspaces(walHints, { geneses, includeJoined: true });
      const needsBulkLocalLookup =
        input.locallyJoinedWorkspaces !== undefined &&
        unfinished.items.some((item) => {
          if (item.kind !== 'accept') return false;
          const ws = workspaces.find((w) => hex(w.genesis) === item.genesisHex);
          return ws !== undefined && ws.isLocallyJoined === undefined;
        });
      const localJoinedGeneses = new Set<string>();
      let localJoinedReadFailure: unknown = undefined;
      if (needsBulkLocalLookup && input.locallyJoinedWorkspaces) {
        const localJoinedRes = yield* Effect.result(input.locallyJoinedWorkspaces(geneses));
        if (Result.isFailure(localJoinedRes)) {
          localJoinedReadFailure = localJoinedRes.failure;
        } else {
          for (const item of localJoinedRes.success) localJoinedGeneses.add(item.genesisHex);
        }
      }
      const forceReadOnly = reverifyOptions?.readOnly === true;
      const confirmedHalted: AccountPairingRequesterWorkspace[] = [];
      const confirmedJoined: {
        item: PendingVerifyItem;
        workspace: AccountPairingRequesterWorkspace;
      }[] = [];
      const verifiedReadOnly: PendingVerifyItem[] = [];
      const verifiedInactive: PendingVerifyItem[] = [];
      let unresolvedFailure: unknown = undefined;
      let hasMissingWorkspace = false;
      for (const item of unfinished.items) {
        const workspace = workspaces.find((w) => hex(w.genesis) === item.genesisHex);
        if (!workspace) {
          hasMissingWorkspace = true;
          continue;
        }
        let locallyInstalled = localJoinedGeneses.has(item.genesisHex);
        let localCheckFailed =
          item.kind === 'accept' && localJoinedReadFailure !== undefined && !locallyInstalled;
        if (!locallyInstalled && item.kind === 'accept' && workspace.isLocallyJoined) {
          const localRes = yield* Effect.result(workspace.isLocallyJoined());
          if (Result.isFailure(localRes)) {
            localCheckFailed = true;
            if (unresolvedFailure === undefined) unresolvedFailure = localRes.failure;
          } else {
            locallyInstalled = localRes.success;
          }
        }
        if (
          localCheckFailed &&
          localJoinedReadFailure !== undefined &&
          unresolvedFailure === undefined
        ) {
          unresolvedFailure = localJoinedReadFailure;
        }
        if (
          item.kind === 'signer' ||
          forceReadOnly ||
          now() >= row.expires_at ||
          locallyInstalled ||
          localCheckFailed
        ) {
          const requested =
            item.kind === 'accept'
              ? decoded.success.rows.find((r) => hex(r.genesis) === item.genesisHex)
              : undefined;
          if (
            item.kind === 'accept' &&
            locallyInstalled &&
            !localCheckFailed &&
            workspace.verifyActiveAdmission &&
            requested
          ) {
            const res = yield* Effect.result(
              workspace.verifyActiveAdmission(raw(item.admissionRecordHashHex), requested)
            );
            if (Result.isFailure(res)) {
              if (isUpgradeRequiredFailure(res.failure)) {
                confirmedHalted.push(workspace);
              } else if (isTerminalInstallFailure(res.failure)) {
                verifiedInactive.push(item);
              } else if (unresolvedFailure === undefined) {
                unresolvedFailure = res.failure;
              }
            } else if (res.success) {
              confirmedJoined.push({ item, workspace });
            } else {
              verifiedInactive.push(item);
            }
          } else {
            const res = yield* Effect.result(
              workspace.admissionSigner(raw(item.admissionRecordHashHex))
            );
            if (Result.isFailure(res)) {
              if (isUpgradeRequiredFailure(res.failure)) {
                confirmedHalted.push(workspace);
              } else if (isTerminalInstallFailure(res.failure)) {
                verifiedInactive.push(item);
              } else if (unresolvedFailure === undefined) {
                unresolvedFailure = res.failure;
              }
            } else if (localCheckFailed) {
              continue;
            } else if (item.kind === 'accept' && locallyInstalled) {
              confirmedJoined.push({ item, workspace });
            } else {
              verifiedReadOnly.push(item);
            }
          }
        } else {
          const requested = decoded.success.rows.find((r) => hex(r.genesis) === item.genesisHex);
          if (!requested) {
            verifiedReadOnly.push(item);
            continue;
          }
          const res = yield* Effect.result(
            workspace.acceptHistory(raw(item.admissionRecordHashHex), requested)
          );
          if (Result.isFailure(res)) {
            if (isUpgradeRequiredFailure(res.failure)) {
              confirmedHalted.push(workspace);
            } else if (isTerminalInstallFailure(res.failure)) {
              verifiedInactive.push(item);
            } else if (unresolvedFailure === undefined) {
              unresolvedFailure = res.failure;
            }
          } else {
            confirmedJoined.push({ item, workspace });
          }
        }
      }
      if (confirmedHalted.length > 0) {
        yield* Effect.result(persistHaltBatch(row.lookup_id, confirmedHalted));
      }
      for (const { item, workspace } of confirmedJoined) {
        const genesisHex = hex(workspace.genesis);
        yield* sql(
          store.addJoined(row.lookup_id, `genesis:${genesisHex}:${workspace.workspaceId}`)
        );
        yield* sql(store.addJoined(row.lookup_id, workspace.workspaceId));
        yield* markVerifyDone(row.lookup_id, `${item.round}:${genesisHex}`);
      }
      for (const item of verifiedInactive) {
        yield* sql(
          store.addJoined(row.lookup_id, `verify:inactive:${item.round}:${item.genesisHex}`)
        );
        yield* markVerifyDone(row.lookup_id, `${item.round}:${item.genesisHex}`);
      }
      for (const item of verifiedReadOnly) {
        yield* markVerifyDone(row.lookup_id, `${item.round}:${item.genesisHex}`);
      }
      if (unresolvedFailure !== undefined) {
        return yield* Effect.fail(unresolvedFailure);
      }
      if (
        hasMissingWorkspace &&
        (reverifyOptions?.requireAllResolved ||
          (confirmedHalted.length === 0 && parseHaltEntries(entries).byGenesis.size === 0))
      ) {
        return yield* Effect.fail(fail('network'));
      }
    });
  const preserveHaltedWorkspacesBeforeCancel = (row: RequestRow) =>
    Effect.gen(function* () {
      yield* flushPendingVerifyDone(row.lookup_id);
      yield* reverifyUnfinished(row, { readOnly: true, requireAllResolved: true });
      const pending = pendingHaltWrites.get(row.lookup_id);
      if (pending && pending.size > 0) {
        yield* writeHaltAtomically(row.lookup_id, pending);
        pendingHaltWrites.delete(row.lookup_id);
      }
      const entries = yield* sql(joinedSet(row.lookup_id));
      if (parseHaltEntries(entries).byGenesis.size > 0) return;
      const persistedFlag = store.isUpgradeHalted
        ? yield* sql(store.isUpgradeHalted(row.lookup_id))
        : false;
      if (!persistedFlag) return;
      const decoded = decodePairingRequest(row.request);
      if (Result.isFailure(decoded)) return;
      const joinedGeneses = new Set<string>();
      for (const entry of entries) {
        if (entry.startsWith('genesis:') && entry.length > 73 && entry[72] === ':') {
          joinedGeneses.add(entry.slice(8, 72));
        }
      }
      const persistedHalts = parseHaltEntries(yield* sql(store.joined(WORKSPACE_HALT_SCOPE)));
      const toPersist: { lookupId: string; workspaceId: string }[] = [];
      for (const item of decoded.success.rows) {
        const genesisHex = hex(item.genesis);
        if (joinedGeneses.has(genesisHex) || persistedHalts.byGenesis.has(genesisHex)) continue;
        const wsId = listedByGenesis.get(genesisHex)?.workspaceId ?? genesisHex;
        inMemoryWorkspaceHalts.set(genesisHex, wsId);
        toPersist.push({
          lookupId: WORKSPACE_HALT_SCOPE,
          workspaceId: `halt:${genesisHex}:${wsId}`,
        });
      }
      if (toPersist.length > 0) yield* addJoinedAll(toPersist);
    });
  const isHalted = (lookupId: string, requestBytes?: Uint8Array) =>
    Effect.gen(function* () {
      if (upgradeHalted.has(lookupId)) return true;
      const persistedFlag = store.isUpgradeHalted
        ? yield* sql(store.isUpgradeHalted(lookupId))
        : false;
      if (persistedFlag) {
        upgradeHalted.add(lookupId);
        return true;
      }
      const entries = yield* sql(store.joined(lookupId));
      if (parseHaltEntries(entries).byGenesis.size > 0) {
        upgradeHalted.add(lookupId);
        if (store.recordUpgradeHalt) {
          yield* Effect.result(sql(store.recordUpgradeHalt(lookupId, now())));
        }
        return true;
      }
      if (parseUnfinishedVerifications(lookupId, entries).hasAny) {
        return true;
      }
      if (requestBytes) {
        const decoded = decodePairingRequest(requestBytes);
        if (Result.isSuccess(decoded)) {
          let workspaceHalts = yield* persistedWorkspaceHalts();
          const matched: [string, string][] = [];
          for (const item of decoded.success.rows) {
            const genesisHex = hex(item.genesis);
            const wsId = workspaceHalts.byGenesis.get(genesisHex);
            if (wsId !== undefined) matched.push([genesisHex, wsId]);
          }
          if (matched.length > 0) {
            upgradeHalted.add(lookupId);
            for (const [genesisHex, wsId] of matched) {
              yield* Effect.result(sql(store.addJoined(lookupId, `halt:${genesisHex}:${wsId}`)));
            }
            if (store.recordUpgradeHalt) {
              yield* Effect.result(sql(store.recordUpgradeHalt(lookupId, now())));
            }
            return true;
          }
        }
      }
      return false;
    });
  const terminal = (lookupId: string) =>
    Effect.map(sql(store.terminal(lookupId)), (state) => (state ? { state } : undefined));
  /** First terminal state wins; it is never replaced or revived. */
  const settle = (lookupId: string, role: 'requester' | 'approver', state: Terminal) =>
    Effect.flatMap(sql(store.settle(lookupId, role, state, now())), () =>
      Effect.sync(() => {
        if (role === 'requester') secrets.get(lookupId)?.fill(0);
        secrets.delete(lookupId);
        permanentlyFailed.delete(lookupId);
        verifiedSigners.delete(lookupId);
      })
    );
  const withKeys = <A, E, R>(
    secret: Uint8Array,
    use: (keys: PairingKeys) => Effect.Effect<A, E, R>
  ) =>
    Effect.acquireUseRelease(fromResult(derivePairingKeys(secret), 'invalid-input'), use, (keys) =>
      Effect.sync(() => disposePairingKeys(keys))
    );
  const parseCode = (code: string) => fromResult(parsePairingString(code), 'invalid-input');

  /** Only the workspaces a request names; listing others would open them for nothing. */
  const requestedGeneses = (request: PairingRequest): AccountPairingRequesterFilter => ({
    geneses: new Set(request.rows.map((item) => hex(item.genesis))),
  });

  // ----- New device -----

  const latestRequest = () =>
    Effect.map(store.latestRequest(), (record) => (record ? toRequestRow(record) : undefined));
  const joinedSet = (lookupId: string) => store.joined(lookupId);
  const stateOf = Effect.fnUntraced(function* (
    row: RequestRow,
    knownWorkspaces?: readonly AccountPairingRequesterWorkspace[]
  ) {
    const request = yield* fromResult(decodePairingRequest(row.request), 'corrupt');
    const joined = yield* sql(joinedSet(row.lookup_id));
    const joinedIdByGenesis = new Map<string, string>();
    const haltedIdByGenesis = new Map<string, string>();
    for (const entry of joined) {
      if (entry.startsWith('genesis:') && entry.length > 73 && entry[72] === ':') {
        joinedIdByGenesis.set(entry.slice(8, 72), entry.slice(73));
      } else if (entry.startsWith('halt:') && entry.length > 70 && entry[69] === ':') {
        haltedIdByGenesis.set(entry.slice(5, 69), entry.slice(70));
      }
    }
    const settled = (yield* terminal(row.lookup_id))?.state;
    const halted = settled !== 'cancelled' && (yield* isHalted(row.lookup_id, row.request));
    if (halted) {
      let workspaceHalts = yield* persistedWorkspaceHalts();
      for (const item of request.rows) {
        const genesisHex = hex(item.genesis);
        const wsId = workspaceHalts.byGenesis.get(genesisHex);
        if (wsId !== undefined && !haltedIdByGenesis.has(genesisHex)) {
          haltedIdByGenesis.set(genesisHex, wsId);
        }
      }
      if (haltedIdByGenesis.size === 0) {
        const unfinished = parseUnfinishedVerifications(row.lookup_id, joined);
        for (const [genesisHex, wsId] of unfinished.byGenesis) {
          haltedIdByGenesis.set(genesisHex, wsId);
        }
      }
    }
    const workspaces =
      knownWorkspaces ??
      (halted ? [] : yield* requesterWorkspaces(undefined, requestedGeneses(request)));
    const secret = secrets.get(row.lookup_id);
    const covered = coverage.get(row.lookup_id);
    const status: AccountPairingState['status'] = halted
      ? 'upgrade-required'
      : settled === 'approved'
        ? 'joined'
        : settled === 'declined'
          ? 'declined'
          : settled
            ? 'expired'
            : 'waiting';
    return {
      lookupId: row.lookup_id,
      direction: request.direction,
      pairingString:
        status === 'waiting' && secret && request.direction === 'requester-shows'
          ? formatPairingString(Result.getOrThrow(encodePairingSecret(secret)))
          : null,
      expiresAt: request.expiresAt,
      status,
      workspaces: request.rows.map((item) => {
        const genesisHex = hex(item.genesis);
        const workspace =
          workspaces.find((candidate) => hex(candidate.genesis) === genesisHex) ??
          listedByGenesis.get(genesisHex);
        const workspaceId =
          workspace?.workspaceId ??
          joinedIdByGenesis.get(genesisHex) ??
          haltedIdByGenesis.get(genesisHex) ??
          genesisHex;
        const isJoined = joined.has(workspaceId) || joinedIdByGenesis.has(genesisHex);
        const isUpgradeHalted = halted && haltedIdByGenesis.has(genesisHex);
        return {
          workspaceId,
          name: workspace?.name ?? workspaceId,
          state: isJoined
            ? ('joined' as const)
            : blocked.get(row.lookup_id)?.has(workspaceId)
              ? ('blocked' as const)
              : ('pending' as const),
          approval:
            isJoined || covered?.approved.has(hex(item.genesis))
              ? ('approved' as const)
              : covered?.seen
                ? ('omitted' as const)
                : ('waiting' as const),
          ...(isUpgradeHalted ? { upgradeRequired: true } : {}),
        };
      }),
    } satisfies AccountPairingState;
  });
  const submitExact = (
    row: RequestRow,
    request: PairingRequest,
    knownWorkspaces?: readonly AccountPairingRequesterWorkspace[]
  ) =>
    Effect.gen(function* () {
      const workspaces =
        knownWorkspaces ?? (yield* requesterWorkspaces(undefined, requestedGeneses(request)));
      yield* relay.submit({
        lookupId: row.lookup_id,
        requestHex: hex(row.request),
        requestTagHex: row.request_tag,
        direction: request.direction,
        deviceName: request.deviceName,
        expiresAt: request.expiresAt,
        workspaces: request.rows.flatMap((item) => {
          const workspace =
            workspaces.find((candidate) => hex(candidate.genesis) === hex(item.genesis)) ??
            listedByGenesis.get(hex(item.genesis));
          return workspace
            ? [{ workspaceId: workspace.workspaceId, genesisHash: hex(item.genesis) }]
            : [];
        }),
      });
    });
  /** Ends the latest request locally if it is past its own expiry or its secret is gone. */
  const expireStale = Effect.fnUntraced(function* () {
    const row = yield* sql(latestRequest());
    if (!row || (yield* terminal(row.lookup_id))) return row;
    if (!secrets.has(row.lookup_id)) yield* reverifyUnfinished(row);
    if (yield* isHalted(row.lookup_id, row.request)) return row;
    if (now() >= row.expires_at || !secrets.has(row.lookup_id)) {
      const decoded = decodePairingRequest(row.request);
      if (Result.isSuccess(decoded) && decoded.success.rows.length > 0) {
        let joined = yield* sql(joinedSet(row.lookup_id));
        const joinedIdByGenesis = new Map<string, string>();
        let repaired = false;
        for (const entry of joined) {
          if (entry.startsWith('genesis:') && entry.length > 73 && entry[72] === ':') {
            const genesisHex = entry.slice(8, 72);
            const wsId = entry.slice(73);
            joinedIdByGenesis.set(genesisHex, wsId);
            if (!joined.has(wsId)) {
              yield* sql(store.addJoined(row.lookup_id, wsId));
              repaired = true;
            }
          }
        }
        if (repaired) joined = yield* sql(joinedSet(row.lookup_id));
        if (
          decoded.success.rows.every((item) => {
            const wsId = joinedIdByGenesis.get(hex(item.genesis));
            return wsId !== undefined && joined.has(wsId);
          })
        ) {
          yield* settle(row.lookup_id, 'requester', 'approved');
          return row;
        }
      }
      yield* settle(row.lookup_id, 'requester', 'expired');
    }
    return row;
  });

  const requestAccountPairing = Effect.fnUntraced(function* (options: {
    pairingString?: string;
    expiresAt?: number;
    /** Automatic requests must never adopt or replace another window's retained request. */
    preserveExisting?: true;
    workspaceId?: string;
    workspace?: { workspaceId: string; name: string; genesisHash: string };
    primaryWorkspace?: { workspaceId: string; name: string; genesisHash: string };
  }) {
    const hints = options.workspace ? [options.workspace] : undefined;
    const targetWorkspaceId = options.workspaceId ?? options.workspace?.workspaceId;
    if (
      options.expiresAt !== undefined &&
      (!Number.isSafeInteger(options.expiresAt) ||
        options.expiresAt <= now() ||
        options.expiresAt > now() + PAIRING_REQUEST_MAX_LIFETIME_MS)
    )
      return yield* Effect.fail(fail('pairing-expired'));
    yield* flushPendingVerifyDone();
    yield* flushPendingHaltWrites();
    const current = yield* expireStale();
    const open = current && !(yield* terminal(current.lookup_id));
    const currentHalted = Boolean(
      current && open && (yield* isHalted(current.lookup_id, current.request))
    );
    const sameCode =
      current && open && options.pairingString !== undefined
        ? yield* usingCode(options.pairingString, (secret) =>
            withKeys(secret, (keys) => Effect.succeed(hex(keys.lookupId) === current.lookup_id))
          )
        : false;
    let workspaceHalts = yield* persistedWorkspaceHalts();
    const haltedMatchesTarget = (row: RequestRow) =>
      Effect.gen(function* () {
        if (!targetWorkspaceId) return true;
        const decoded = decodePairingRequest(row.request);
        if (Result.isFailure(decoded)) return false;
        const rowGeneses = new Set(decoded.success.rows.map((item) => hex(item.genesis)));
        const joined = yield* sql(joinedSet(row.lookup_id));
        const haltedGeneses = new Set<string>();
        const haltedWorkspaceIds = new Set<string>();
        for (const entry of joined) {
          if (entry.startsWith('halt:') && entry.length > 70 && entry[69] === ':') {
            haltedGeneses.add(entry.slice(5, 69));
            haltedWorkspaceIds.add(entry.slice(70));
          }
        }
        for (const genesisHex of rowGeneses) {
          const wsId = workspaceHalts.byGenesis.get(genesisHex);
          if (wsId !== undefined) {
            haltedGeneses.add(genesisHex);
            haltedWorkspaceIds.add(wsId);
          }
        }
        if (haltedGeneses.size === 0) {
          const unfinished = parseUnfinishedVerifications(row.lookup_id, joined);
          for (const [genesisHex, wsId] of unfinished.byGenesis) {
            haltedGeneses.add(genesisHex);
            haltedWorkspaceIds.add(wsId);
          }
        }
        const matchGeneses = haltedGeneses.size > 0 ? haltedGeneses : rowGeneses;
        if (haltedWorkspaceIds.has(targetWorkspaceId)) return true;
        if (options.workspace?.genesisHash) return matchGeneses.has(options.workspace.genesisHash);
        for (const genesisHex of matchGeneses) {
          if (listedByGenesis.get(genesisHex)?.workspaceId === targetWorkspaceId) return true;
        }
        for (const entry of joined) {
          if (entry.startsWith('genesis:') && entry.length > 73 && entry[72] === ':') {
            if (matchGeneses.has(entry.slice(8, 72)) && entry.slice(73) === targetWorkspaceId)
              return true;
          }
        }
        const resolved = yield* requesterWorkspaces(hints, {
          workspaceId: targetWorkspaceId,
        }).pipe(Effect.catch(() => Effect.succeed(null)));
        if (resolved === null || resolved.length === 0) return true;
        return resolved.some(
          (w) => w.workspaceId === targetWorkspaceId && matchGeneses.has(hex(w.genesis))
        );
      });
    if (
      current &&
      currentHalted &&
      (options.pairingString === undefined || sameCode) &&
      (yield* haltedMatchesTarget(current))
    ) {
      return yield* stateOf(current, []);
    }
    const syntheticHaltedState = (
      haltedItems: readonly { workspaceId: string; name: string }[]
    ) => ({
      lookupId: '',
      direction: 'requester-shows' as const,
      pairingString: null,
      expiresAt: options.expiresAt ?? now(),
      status: 'upgrade-required' as const,
      workspaces: haltedItems.map((item) => ({
        workspaceId: item.workspaceId,
        name: item.name,
        state: 'pending' as const,
        approval: 'approved' as const,
        upgradeRequired: true,
      })),
    });
    const checkWorkspaceId = targetWorkspaceId ?? options.primaryWorkspace?.workspaceId;
    const checkGenesisHash =
      options.workspace?.genesisHash ?? options.primaryWorkspace?.genesisHash;
    const checkWorkspaceName = options.workspace?.name ?? options.primaryWorkspace?.name;
    if (checkWorkspaceId && workspaceHalts.byGenesis.size > 0) {
      let matchedGenesis =
        workspaceHalts.byWorkspaceId.get(checkWorkspaceId) ??
        (checkGenesisHash && workspaceHalts.byGenesis.has(checkGenesisHash)
          ? checkGenesisHash
          : undefined);
      if (!matchedGenesis) {
        for (const [genesisHex] of workspaceHalts.byGenesis) {
          if (listedByGenesis.get(genesisHex)?.workspaceId === checkWorkspaceId) {
            matchedGenesis = genesisHex;
            break;
          }
        }
      }
      if (!matchedGenesis && targetWorkspaceId) {
        const resolved = yield* requesterWorkspaces(hints, {
          workspaceId: targetWorkspaceId,
        });
        const hit = resolved.find(
          (w) => w.workspaceId === targetWorkspaceId && workspaceHalts.byGenesis.has(hex(w.genesis))
        );
        if (hit) matchedGenesis = hex(hit.genesis);
      }
      if (matchedGenesis) {
        return syntheticHaltedState([
          {
            workspaceId: checkWorkspaceId,
            name:
              checkWorkspaceName ?? listedByGenesis.get(matchedGenesis)?.name ?? checkWorkspaceId,
          },
        ]);
      }
    }
    if (current && open && !currentHalted && (options.pairingString === undefined || sameCode)) {
      if (options.expiresAt !== undefined && current.expires_at !== options.expiresAt)
        return yield* Effect.fail(
          fail(options.preserveExisting ? 'pairing-elsewhere' : 'pairing-tampered')
        );
      // Retry the exact original; a retry never extends the request.
      const request = yield* fromResult(decodePairingRequest(current.request), 'corrupt');
      const workspaces = yield* requesterWorkspaces(hints, requestedGeneses(request));
      yield* submitExact(current, request, workspaces);
      return yield* stateOf(current, workspaces);
    }
    if (current && open && options.preserveExisting)
      return yield* Effect.fail(fail('pairing-elsewhere'));
    if (current && open) {
      yield* preserveHaltedWorkspacesBeforeCancel(current);
      workspaceHalts = yield* persistedWorkspaceHalts();
      yield* settle(current.lookup_id, 'requester', 'cancelled');
    }
    const secret =
      options.pairingString === undefined ? random(16) : yield* parseCode(options.pairingString);
    const prepared = yield* Effect.onExit(
      withKeys(secret, (keys) =>
        Effect.gen(function* () {
          const lookupId = hex(keys.lookupId);
          const used = yield* sql(store.hasRequest(lookupId));
          if (used || (yield* terminal(lookupId))) return yield* Effect.fail(fail('pairing-used'));
          const available = yield* requesterWorkspaces(
            hints,
            targetWorkspaceId ? { workspaceId: targetWorkspaceId } : undefined
          );
          const matched = targetWorkspaceId
            ? available.filter((workspace) => workspace.workspaceId === targetWorkspaceId)
            : available;
          if (matched.length === 0) return yield* Effect.fail(fail('invalid-input'));
          const haltedCandidates = matched.filter(
            (w) =>
              workspaceHalts.byGenesis.has(hex(w.genesis)) ||
              workspaceHalts.byWorkspaceId.has(w.workspaceId)
          );
          const workspaces = matched.filter(
            (w) =>
              !workspaceHalts.byGenesis.has(hex(w.genesis)) &&
              !workspaceHalts.byWorkspaceId.has(w.workspaceId)
          );
          if (workspaces.length === 0 && haltedCandidates.length > 0) {
            return { haltedOnly: haltedCandidates } as const;
          }
          if (workspaces.length === 0) return yield* Effect.fail(fail('invalid-input'));
          // Each workspace stands alone: one that cannot prepare an identity now
          // (for example a stale list entry) is left out, not the whole request.
          const preparedIdentities = yield* Effect.forEach(
            workspaces,
            (workspace) =>
              Effect.map(Effect.result(workspace.identity()), (identity) => ({
                workspace,
                identity,
              })),
            { concurrency: WORKSPACE_CONCURRENCY }
          );
          const rows: PairingRequestRow[] = [];
          for (const { workspace, identity } of preparedIdentities) {
            if (Result.isSuccess(identity))
              rows.push({ genesis: workspace.genesis, ...identity.success });
            else rememberDesktopE2eeFailure('account-pairing-identity', identity.failure);
          }
          if (rows.length === 0) return yield* Effect.fail(fail('invalid-input'));
          const expiresAt = options.expiresAt ?? now() + PAIRING_REQUEST_MAX_LIFETIME_MS;
          if (expiresAt <= now()) return yield* Effect.fail(fail('pairing-expired'));
          const request: PairingRequest = {
            account: input.account,
            lookupId: keys.lookupId,
            direction: options.pairingString === undefined ? 'requester-shows' : 'approver-shows',
            deviceName: input.deviceName,
            expiresAt,
            rows,
          };
          const bytes = yield* fromResult(encodePairingRequest(request), 'invalid-input');
          const tag = yield* fromResult(pairingRequestTag(keys, request), 'invalid-input');
          const row: RequestRow = {
            lookup_id: lookupId,
            request: bytes,
            request_tag: hex(tag),
            direction: request.direction,
            expires_at: request.expiresAt,
          };
          // The exact original is durable before any network step.
          yield* sql(
            store.insertRequest({
              lookupId: row.lookup_id,
              request: row.request,
              requestTag: row.request_tag,
              direction: row.direction,
              expiresAt: row.expires_at,
            })
          );
          return { row, request, available: workspaces } as const;
        })
      ),
      (exit) =>
        Effect.sync(() => {
          // Only a durably journaled request keeps its secret, and only in memory.
          if (Exit.isSuccess(exit) && 'row' in exit.value && exit.value.row)
            secrets.set(exit.value.row.lookup_id, secret);
          else secret.fill(0);
        })
    );
    if ('haltedOnly' in prepared && prepared.haltedOnly)
      return syntheticHaltedState(prepared.haltedOnly);
    yield* submitExact(prepared.row, prepared.request, prepared.available);
    return yield* stateOf(prepared.row, prepared.available);
  });

  const repairHaltedJoinedSiblings = Effect.fnUntraced(function* (row: RequestRow) {
    const pending = pendingJoinedWrites.get(row.lookup_id);
    if (pending && pending.size > 0) {
      for (const [genesisHex, wsId] of [...pending.entries()]) {
        const w1 = yield* Effect.result(
          sql(store.addJoined(row.lookup_id, `genesis:${genesisHex}:${wsId}`))
        );
        if (Result.isFailure(w1)) continue;
        const w2 = yield* Effect.result(sql(store.addJoined(row.lookup_id, wsId)));
        if (Result.isSuccess(w2)) pending.delete(genesisHex);
      }
      if (pending.size === 0) pendingJoinedWrites.delete(row.lookup_id);
    }
    const decoded = decodePairingRequest(row.request);
    if (Result.isFailure(decoded)) return;
    const entries = yield* sql(joinedSet(row.lookup_id));
    const haltedGeneses = parseHaltEntries(entries).byGenesis;
    const joinedGeneses = new Set<string>();
    for (const entry of entries) {
      if (entry.startsWith('genesis:') && entry.length > 73 && entry[72] === ':') {
        const genesisHex = entry.slice(8, 72);
        const wsId = entry.slice(73);
        joinedGeneses.add(genesisHex);
        if (!entries.has(wsId)) yield* Effect.result(sql(store.addJoined(row.lookup_id, wsId)));
      }
    }
    if (haltedGeneses.size === 0) return;
    const unfinishedGeneses = parseUnfinishedVerifications(row.lookup_id, entries).byGenesis;
    const inactiveGeneses = new Set<string>();
    for (const entry of entries) {
      if (entry.startsWith('verify:inactive:')) {
        const rest = entry.slice(16);
        const colon = rest.indexOf(':');
        if (colon !== -1 && rest.length === colon + 65) {
          inactiveGeneses.add(rest.slice(colon + 1));
        }
      }
    }
    const unresolvedGeneses = new Set<string>();
    for (const item of decoded.success.rows) {
      const genesisHex = hex(item.genesis);
      if (
        !haltedGeneses.has(genesisHex) &&
        !joinedGeneses.has(genesisHex) &&
        !unfinishedGeneses.has(genesisHex) &&
        !inactiveGeneses.has(genesisHex)
      ) {
        unresolvedGeneses.add(genesisHex);
      }
    }
    if (unresolvedGeneses.size === 0) return;
    if (input.locallyJoinedWorkspaces) {
      const locallyJoined = yield* input
        .locallyJoinedWorkspaces(unresolvedGeneses)
        .pipe(Effect.catch(() => Effect.succeed([])));
      for (const { workspaceId, genesisHex } of locallyJoined) {
        yield* Effect.result(
          sql(store.addJoined(row.lookup_id, `genesis:${genesisHex}:${workspaceId}`))
        );
        yield* Effect.result(sql(store.addJoined(row.lookup_id, workspaceId)));
      }
      return;
    }
    const candidates = yield* requesterWorkspaces(undefined, { geneses: unresolvedGeneses }).pipe(
      Effect.catch(() => Effect.succeed([]))
    );
    for (const workspace of candidates) {
      if (!workspace.isLocallyJoined) continue;
      const localJoined = yield* workspace
        .isLocallyJoined()
        .pipe(Effect.catch(() => Effect.succeed(false)));
      if (!localJoined) continue;
      yield* Effect.result(
        sql(
          store.addJoined(
            row.lookup_id,
            `genesis:${hex(workspace.genesis)}:${workspace.workspaceId}`
          )
        )
      );
      yield* Effect.result(sql(store.addJoined(row.lookup_id, workspace.workspaceId)));
    }
  });

  const accountPairingRequest = Effect.fnUntraced(function* () {
    yield* flushPendingVerifyDone();
    yield* flushPendingHaltWrites();
    const row = yield* expireStale();
    if (!row) return null;
    if (yield* terminal(row.lookup_id)) return yield* stateOf(row);
    if (yield* isHalted(row.lookup_id, row.request)) {
      yield* repairHaltedJoinedSiblings(row);
      return yield* stateOf(row);
    }
    const request = yield* fromResult(decodePairingRequest(row.request), 'corrupt');
    const secret = secrets.get(row.lookup_id)!;
    const claim = yield* relay.claim(row.lookup_id);
    if (claim?.status === 'declined' && claim.approvals.length === 0) {
      yield* settle(row.lookup_id, 'requester', 'declined');
      return yield* stateOf(row);
    }
    const workspaces = yield* requesterWorkspaces(undefined, requestedGeneses(request));
    const digest = yield* fromResult(pairingRequestDigest(request), 'corrupt');
    yield* withKeys(secret, (keys) =>
      Effect.gen(function* () {
        for (const published of claim?.approvals ?? []) {
          // Anything that fails a check is ignored: the relay may be lying.
          const approval = decodePairingApproval(raw(published.approvalHex));
          if (Result.isFailure(approval)) continue;
          if (
            Result.isFailure(
              verifyPairingApprovalTag(keys, approval.success, raw(published.approvalTagHex))
            ) ||
            hex(approval.success.requestDigest) !== hex(digest)
          )
            continue;
          // The approval is accepted only while this device's own expiry holds.
          if (Result.isFailure(checkPairingRequestLifetime(request, now()))) return;
          const first = approval.success.rows[0];
          if (!first) continue;
          const signerKey = `${hex(digest)}:${hex(first.genesis)}:${hex(first.admissionRecordHash)}`;
          const verified = verifiedSigners.get(row.lookup_id) ?? new Map<string, string>();
          let signerHex = verified.get(signerKey);
          if (signerHex === undefined) {
            const firstWorkspace = workspaces.find(
              (item) => hex(item.genesis) === hex(first.genesis)
            );
            if (!firstWorkspace) continue;
            const signerVerifyKey = nextVerifyKey(yield* sql(joinedSet(row.lookup_id)));
            yield* sql(
              store.addJoined(
                row.lookup_id,
                `verify:signer:${signerVerifyKey}:${hex(firstWorkspace.genesis)}:${hex(first.admissionRecordHash)}:${firstWorkspace.workspaceId}`
              )
            );
            const signer = yield* Effect.result(
              firstWorkspace.admissionSigner(first.admissionRecordHash)
            );
            if (Result.isFailure(signer)) {
              rememberDesktopE2eeFailure('account-pairing-approver', signer.failure);
              if (isUpgradeRequiredFailure(signer.failure)) {
                yield* persistHaltBatch(row.lookup_id, [firstWorkspace]);
                return;
              }
              yield* markVerifyDone(row.lookup_id, signerVerifyKey);
              continue;
            }
            yield* markVerifyDone(row.lookup_id, signerVerifyKey);
            signerHex = hex(signer.success);
            verified.set(signerKey, signerHex);
            verifiedSigners.set(row.lookup_id, verified);
          }
          if (signerHex !== hex(approval.success.approverDeviceId)) continue;
          const covers = coverage.get(row.lookup_id) ?? { seen: false, approved: new Set() };
          covers.seen = true;
          for (const approved of approval.success.rows)
            if (request.rows.some((item) => hex(item.genesis) === hex(approved.genesis)))
              covers.approved.add(hex(approved.genesis));
          coverage.set(row.lookup_id, covers);
          const alreadyJoined = yield* sql(joinedSet(row.lookup_id));
          const historyWorkspaces = approval.success.rows.flatMap((approved) => {
            const workspace = workspaces.find(
              (item) => hex(item.genesis) === hex(approved.genesis)
            );
            return workspace && !alreadyJoined.has(workspace.workspaceId) ? [workspace] : [];
          });
          if (historyWorkspaces.length && historyWorkspaces[0]?.prepareHistoryBatch)
            yield* Effect.result(
              historyWorkspaces[0].prepareHistoryBatch(
                historyWorkspaces.map((workspace) => workspace.workspaceId)
              )
            );
          const tasks: {
            workspace: AccountPairingRequesterWorkspace;
            admissionRecordHashHex: string;
            install: Effect.Effect<void, unknown>;
          }[] = [];
          const seenWorkspaces = new Set<string>();
          for (const approved of approval.success.rows) {
            const workspace = workspaces.find(
              (item) => hex(item.genesis) === hex(approved.genesis)
            );
            if (!workspace || seenWorkspaces.has(workspace.workspaceId)) continue;
            const genesisEntry = `genesis:${hex(approved.genesis)}:${workspace.workspaceId}`;
            if (alreadyJoined.has(workspace.workspaceId)) {
              seenWorkspaces.add(workspace.workspaceId);
              if (!alreadyJoined.has(genesisEntry)) {
                yield* sql(store.addJoined(row.lookup_id, genesisEntry));
              }
              continue;
            }
            if (
              permanentlyFailed.get(row.lookup_id)?.has(workspace.workspaceId) ||
              !request.rows.some((item) => hex(item.genesis) === hex(approved.genesis))
            )
              continue;
            const hints = published.invitations.find(
              (item) =>
                item.workspaceId === workspace.workspaceId &&
                item.genesisHash === hex(approved.genesis)
            );
            const requested = request.rows.find(
              (item) => hex(item.genesis) === hex(approved.genesis)
            );
            if (!requested) continue;
            const install = workspace.acceptHistory(approved.admissionRecordHash, requested, hints);
            seenWorkspaces.add(workspace.workspaceId);
            tasks.push({
              workspace,
              admissionRecordHashHex: hex(approved.admissionRecordHash),
              install,
            });
          }
          const acceptVerifyKey = tasks.length > 0 ? nextVerifyKey(alreadyJoined) : null;
          if (acceptVerifyKey !== null) {
            yield* addJoinedAll(
              tasks.map(({ workspace, admissionRecordHashHex }) => ({
                lookupId: row.lookup_id,
                workspaceId: `verify:accept:${acceptVerifyKey}:${hex(workspace.genesis)}:${admissionRecordHashHex}:${workspace.workspaceId}`,
              }))
            );
          }
          // A failure here affects only that workspace; the next poll retries it.
          const installed = yield* Effect.forEach(
            tasks,
            ({ workspace, install }) =>
              Effect.map(Effect.result(install), (accepted) => ({ workspace, accepted })),
            { concurrency: WORKSPACE_CONCURRENCY }
          );
          const haltedWorkspaces: AccountPairingRequesterWorkspace[] = [];
          const succeededWorkspaces: AccountPairingRequesterWorkspace[] = [];
          for (const { workspace, accepted } of installed) {
            if (Result.isFailure(accepted)) {
              rememberDesktopE2eeFailure('account-pairing-accept', accepted.failure);
              if (isUpgradeRequiredFailure(accepted.failure)) {
                haltedWorkspaces.push(workspace);
                continue;
              }
              const code =
                accepted.failure &&
                typeof accepted.failure === 'object' &&
                'code' in accepted.failure
                  ? accepted.failure.code
                  : undefined;
              if (code === 'pairing-journal-busy') {
                const set = blocked.get(row.lookup_id) ?? new Set<string>();
                set.add(workspace.workspaceId);
                blocked.set(row.lookup_id, set);
              } else if (isTerminalInstallFailure(accepted.failure)) {
                const set = permanentlyFailed.get(row.lookup_id) ?? new Set<string>();
                set.add(workspace.workspaceId);
                permanentlyFailed.set(row.lookup_id, set);
              }
              continue;
            }
            succeededWorkspaces.push(workspace);
          }
          if (haltedWorkspaces.length > 0) {
            yield* persistHaltBatch(row.lookup_id, haltedWorkspaces);
          }
          if (succeededWorkspaces.length > 0) {
            const pending = pendingJoinedWrites.get(row.lookup_id) ?? new Map<string, string>();
            for (const workspace of succeededWorkspaces) {
              blocked.get(row.lookup_id)?.delete(workspace.workspaceId);
              permanentlyFailed.get(row.lookup_id)?.delete(workspace.workspaceId);
              pending.set(hex(workspace.genesis), workspace.workspaceId);
            }
            pendingJoinedWrites.set(row.lookup_id, pending);
          }
          if (haltedWorkspaces.length === 0 && acceptVerifyKey !== null) {
            const rounds = pendingVerifyDone.get(row.lookup_id) ?? new Set<string>();
            rounds.add(acceptVerifyKey);
            pendingVerifyDone.set(row.lookup_id, rounds);
          } else if (haltedWorkspaces.length > 0 && acceptVerifyKey !== null) {
            for (const workspace of succeededWorkspaces) {
              yield* markVerifyDone(row.lookup_id, `${acceptVerifyKey}:${hex(workspace.genesis)}`);
            }
          }
          for (const workspace of succeededWorkspaces) {
            const genesisHex = hex(workspace.genesis);
            yield* sql(
              store.addJoined(row.lookup_id, `genesis:${genesisHex}:${workspace.workspaceId}`)
            );
            yield* sql(store.addJoined(row.lookup_id, workspace.workspaceId));
            const pending = pendingJoinedWrites.get(row.lookup_id);
            pending?.delete(genesisHex);
            if (pending && pending.size === 0) pendingJoinedWrites.delete(row.lookup_id);
          }
          if (haltedWorkspaces.length > 0) return;
          if (acceptVerifyKey !== null) {
            yield* markVerifyDone(row.lookup_id, acceptVerifyKey);
          }
        }
      })
    );
    if (yield* isHalted(row.lookup_id, row.request)) return yield* stateOf(row, workspaces);
    let joined = yield* sql(joinedSet(row.lookup_id));
    const joinedIdByGenesis = new Map<string, string>();
    let repairedJoined = false;
    for (const entry of joined) {
      if (entry.startsWith('genesis:') && entry.length > 73 && entry[72] === ':') {
        const genesisHex = entry.slice(8, 72);
        const wsId = entry.slice(73);
        joinedIdByGenesis.set(genesisHex, wsId);
        if (!joined.has(wsId)) {
          yield* sql(store.addJoined(row.lookup_id, wsId));
          repairedJoined = true;
        }
      }
    }
    if (repairedJoined) joined = yield* sql(joinedSet(row.lookup_id));
    const requested = request.rows.flatMap((item) => {
      const genesisHex = hex(item.genesis);
      const workspace =
        workspaces.find((candidate) => hex(candidate.genesis) === genesisHex) ??
        listedByGenesis.get(genesisHex);
      const id = workspace?.workspaceId ?? joinedIdByGenesis.get(genesisHex);
      return id ? [id] : [];
    });
    if (requested.length === request.rows.length && requested.every((id) => joined.has(id)))
      yield* settle(row.lookup_id, 'requester', 'approved');
    else if (now() >= row.expires_at) yield* settle(row.lookup_id, 'requester', 'expired');
    return yield* stateOf(row, workspaces);
  });

  const cancelAccountPairing = Effect.fnUntraced(function* (options?: {
    expectedLookupId: string;
  }) {
    if (options && !/^[0-9a-f]{32}$/.test(options.expectedLookupId))
      return yield* Effect.fail(fail('invalid-input'));
    const row = yield* sql(latestRequest());
    if (
      row &&
      (!options || row.lookup_id === options.expectedLookupId) &&
      !(yield* terminal(row.lookup_id))
    ) {
      yield* preserveHaltedWorkspacesBeforeCancel(row);
      yield* settle(row.lookup_id, 'requester', 'cancelled');
    }
  });

  // ----- Approving device -----

  /** Fetches the request for a code and authenticates it. Journaled bytes are used
   * on resume, and must equal whatever the relay returns. */
  const verifiedRequests = new Map<string, NonNullable<E2eeAccountPairingReplies['read']>>();
  const authenticate = Effect.fnUntraced(function* (keys: PairingKeys) {
    const lookupId = hex(keys.lookupId);
    const settled = (yield* terminal(lookupId))?.state;
    if (settled === 'expired') return yield* Effect.fail(fail('pairing-expired'));
    if (settled) return yield* Effect.fail(fail('pairing-used'));
    for (const [id, cached] of verifiedRequests)
      if (cached.expiresAt <= now()) verifiedRequests.delete(id);
    const relayed = verifiedRequests.get(lookupId) ?? (yield* relay.read(lookupId));
    const retained = yield* sql(store.approvedRequest(lookupId));
    const journaled = retained
      ? { request: retained.request, request_tag: retained.requestTag }
      : undefined;
    if (
      relayed &&
      journaled &&
      (relayed.requestHex !== hex(journaled.request) ||
        relayed.requestTagHex !== journaled.request_tag)
    )
      return yield* Effect.fail(fail('pairing-tampered'));
    const bytes = journaled
      ? new Uint8Array(journaled.request)
      : relayed
        ? raw(relayed.requestHex)
        : null;
    const tag = journaled?.request_tag ?? relayed?.requestTagHex;
    if (!bytes || !tag) return null;
    const decoded = decodePairingRequest(bytes);
    if (Result.isFailure(decoded)) return yield* Effect.fail(fail('pairing-tampered'));
    const request = decoded.success;
    if (
      Result.isFailure(verifyPairingRequestTag(keys, request, raw(tag))) ||
      hex(request.lookupId) !== lookupId ||
      request.account !== input.account
    )
      return yield* Effect.fail(fail('pairing-tampered'));
    if (request.rows.some((row) => Result.isFailure(evidenceKeyBundle(row.possessionEvidence))))
      return yield* Effect.fail(fail('pairing-tampered'));
    const lifetime = checkPairingRequestLifetime(request, now());
    if (Result.isFailure(lifetime)) {
      if (lifetime.failure.code === 'expired') yield* settle(lookupId, 'approver', 'expired');
      return yield* Effect.fail(fail('pairing-expired'));
    }
    if (relayed) {
      if (verifiedRequests.size >= 32 && !verifiedRequests.has(lookupId))
        verifiedRequests.delete(verifiedRequests.keys().next().value!);
      verifiedRequests.set(lookupId, structuredClone(relayed));
    }
    return { lookupId, request, bytes, tag, relayed };
  });

  /** `lookupId` is the code's public relay lookup key, for a live request hint. */
  const accountPairingCode = () =>
    Effect.sync(() => {
      const secret = random(16);
      let keys: PairingKeys | undefined;
      try {
        keys = Result.getOrThrow(derivePairingKeys(secret));
        return {
          pairingString: formatPairingString(Result.getOrThrow(encodePairingSecret(secret))),
          expiresAt: now() + PAIRING_REQUEST_MAX_LIFETIME_MS,
          lookupId: hex(keys.lookupId),
        };
      } finally {
        if (keys) disposePairingKeys(keys);
        secret.fill(0);
      }
    });

  /** Holders whose release failed (for example a restart-required close). Each later
   * operation retries them first; after three failed attempts a holder is dropped and
   * reported. Bounded so a persistent failure cannot grow the list or spin. */
  const failedReleases: { workspace: AccountPairingApproverWorkspace; attempts: number }[] = [];
  const RELEASE_ATTEMPTS = 3;
  const RETAINED_RELEASES = 16;
  const releaseOne = (workspace: AccountPairingApproverWorkspace, attempts: number) =>
    workspace.release
      ? workspace.release().pipe(
          Effect.catch((cause) =>
            Effect.sync(() => {
              rememberDesktopE2eeFailure('account-pairing-release', cause);
              if (attempts + 1 < RELEASE_ATTEMPTS && failedReleases.length < RETAINED_RELEASES)
                failedReleases.push({ workspace, attempts: attempts + 1 });
            })
          )
        )
      : Effect.void;
  const retryFailedReleases = Effect.suspend(() =>
    Effect.forEach(failedReleases.splice(0), (item) => releaseOne(item.workspace, item.attempts), {
      discard: true,
    })
  );
  /** Releases every listed approver workspace when the operation ends, however it ends. */
  const releasing = <A, E, R>(
    work: (
      list: (
        filter?: AccountPairingApproverFilter
      ) => Effect.Effect<readonly AccountPairingApproverWorkspace[], unknown>
    ) => Effect.Effect<A, E, R>
  ) =>
    Effect.suspend(() => {
      const listed: AccountPairingApproverWorkspace[] = [];
      const list = (filter?: AccountPairingApproverFilter) =>
        Effect.tap(input.approverWorkspaces(filter), (all) =>
          Effect.sync(() => listed.push(...all))
        );
      return Effect.andThen(
        retryFailedReleases,
        work(list).pipe(
          Effect.ensuring(
            Effect.suspend(() =>
              Effect.forEach(listed, (workspace) => releaseOne(workspace, 0), { discard: true })
            )
          )
        )
      );
    });
  const inspectAccountPairing = (pairingString: string) =>
    releasing((list) =>
      usingCode(pairingString, (secret) =>
        withKeys(secret, (keys) =>
          Effect.gen(function* () {
            const found = yield* authenticate(keys);
            if (!found) return null;
            const geneses = new Set(found.request.rows.map((item) => hex(item.genesis)));
            const workspaces = yield* list({ geneses });
            const preview: AccountPairingPreview = {
              requestId: found.relayed?.requestId ?? found.lookupId,
              deviceName: found.request.deviceName,
              approximateLocation: found.relayed?.approximateLocation ?? null,
              requestedAt:
                found.relayed?.requestedAt ??
                found.request.expiresAt - PAIRING_REQUEST_MAX_LIFETIME_MS,
              expiresAt: found.request.expiresAt,
              workspaces: [],
              unavailable: [],
            };
            for (const item of found.request.rows) {
              const workspace = workspaces.find(
                (candidate) => hex(candidate.genesis) === hex(item.genesis)
              );
              if (workspace)
                preview.workspaces.push({
                  workspaceId: workspace.workspaceId,
                  name: workspace.name,
                });
              else {
                const hint = found.relayed?.workspaces.find(
                  (hinted) => hinted.genesisHash === hex(item.genesis)
                );
                const workspaceId = hint?.workspaceId ?? hex(item.genesis);
                preview.unavailable.push({ workspaceId, name: workspaceId });
              }
            }
            return preview;
          })
        )
      )
    );

  /** Admissions are keyed by workspace and the new device's signing key, not by
   * request: a later request for the same retained identity, for example after the
   * first expired before delivery, reuses the exact original and never re-signs. */
  const admission = (workspaceId: string, signingKey: Uint8Array) =>
    Effect.map(store.admission(workspaceId, hex(signingKey)), (record) =>
      record ? toAdmissionRow(record) : undefined
    );
  const signedFor = (lookupId: string) => store.admissionCount(lookupId);

  const approveAccountPairing = (options: {
    pairingString: string;
    requestId: string;
    workspaceIds: readonly string[];
  }) =>
    releasing((list) =>
      usingCode(options.pairingString, (secret) =>
        withKeys(secret, (keys) =>
          Effect.gen(function* () {
            const cached = completedApprovals.get(hex(keys.lookupId));
            const scope = JSON.stringify([...options.workspaceIds].sort());
            if (cached) {
              if (cached.expiresAt <= now()) return yield* Effect.fail(fail('pairing-expired'));
              if (cached.requestId !== options.requestId || cached.scope !== scope)
                return yield* Effect.fail(fail('pairing-used'));
              return structuredClone(cached.result);
            }
            const found = yield* authenticate(keys);
            if (!found) return yield* Effect.fail(fail('pairing-expired'));
            if (found.relayed && found.relayed.requestId !== options.requestId)
              return yield* Effect.fail(fail('invalid-input'));
            const { lookupId, request } = found;
            const geneses = new Set(request.rows.map((item) => hex(item.genesis)));
            const workspaceIds = new Set(options.workspaceIds);
            const all = yield* list({ geneses, workspaceIds });
            const selected = options.workspaceIds.map((id) => {
              const workspace = all.find((item) => item.workspaceId === id);
              const row =
                workspace &&
                request.rows.find((item) => hex(item.genesis) === hex(workspace.genesis));
              return workspace && row ? { workspace, row } : null;
            });
            if (selected.length === 0 || selected.some((item) => !item))
              return yield* Effect.fail(fail('invalid-input'));
            yield* sql(store.putApprovedRequest(lookupId, found.bytes, found.tag));
            const outcomes = new Map<
              string,
              AccountPairingApproval['workspaces'][number]['outcome']
            >();
            // Sign each workspace and identity once; the original is durable before any
            // network step. Refresh network calls run concurrently across selected
            // workspaces, then tag/expiry rechecks, signing and SQLite journaling stay
            // sequential under the caller's permit.
            const toSign: { workspace: AccountPairingApproverWorkspace; row: PairingRequestRow }[] =
              [];
            for (const item of selected) {
              const { workspace, row } = item!;
              const existing = yield* sql(admission(workspace.workspaceId, rowAdmissionKey(row)));
              if (existing) {
                if (existing.genesis !== hex(workspace.genesis))
                  return yield* Effect.fail(fail('corrupt'));
                continue;
              }
              toSign.push({ workspace, row });
            }
            const batch = toSign[0]?.workspace.batch;
            const needsRefresh = toSign.filter(({ workspace }) => {
              const hinted = found.relayed?.workspaces.find(
                (item) =>
                  item.workspaceId === workspace.workspaceId &&
                  item.genesisHash === hex(workspace.genesis)
              )?.checkpoint;
              return (
                !hinted ||
                !workspace.checkpoint ||
                hinted.headHash !== workspace.checkpoint.headHash ||
                hinted.length !== workspace.checkpoint.length
              );
            });
            const refreshed =
              batch &&
              needsRefresh.every((item) => item.workspace.batch === batch) &&
              needsRefresh.length
                ? yield* Effect.result(batch.refresh(needsRefresh.map((item) => item.workspace)))
                : null;
            const refreshedByWorkspace = yield* Effect.forEach(
              toSign,
              ({ workspace, row }) =>
                Effect.map(
                  !needsRefresh.some((item) => item.workspace === workspace)
                    ? Effect.succeed(Result.succeed(undefined))
                    : refreshed &&
                        Result.isSuccess(refreshed) &&
                        refreshed.success.has(workspace.workspaceId)
                      ? Effect.succeed(refreshed.success.get(workspace.workspaceId)!)
                      : workspace.refresh
                        ? Effect.result(workspace.refresh())
                        : Effect.succeed(Result.succeed(undefined)),
                  (refreshed) => ({ workspace, row, refreshed })
                ),
              { concurrency: WORKSPACE_CONCURRENCY }
            );
            for (const { workspace, row, refreshed } of refreshedByWorkspace) {
              // A failed refresh or signature affects only this workspace.
              if (Result.isFailure(refreshed)) {
                if (refusesApproval(refreshed.failure))
                  return yield* Effect.fail(refreshed.failure);
                rememberDesktopE2eeFailure('account-pairing-refresh', refreshed.failure);
                outcomes.set(workspace.workspaceId, 'not-admitted');
                continue;
              }
              // Checked again after the network step, immediately before signing.
              if (Result.isFailure(verifyPairingRequestTag(keys, request, raw(found.tag))))
                return yield* Effect.fail(fail('pairing-tampered'));
              const lifetime = checkPairingRequestLifetime(request, now());
              if (Result.isFailure(lifetime)) {
                if (lifetime.failure.code === 'expired') {
                  yield* settle(lookupId, 'approver', 'expired');
                  return yield* Effect.fail(fail('pairing-expired'));
                }
                return yield* Effect.fail(fail('pairing-tampered'));
              }
              const original = workspace.original
                ? yield* Effect.result(workspace.original(row))
                : Result.succeed(null);
              if (Result.isFailure(original)) {
                if (refusesApproval(original.failure)) return yield* Effect.fail(original.failure);
                rememberDesktopE2eeFailure('account-pairing-original', original.failure);
                outcomes.set(workspace.workspaceId, 'not-admitted');
                continue;
              }
              if (original.success) {
                yield* sql(
                  store.insertAdmission({
                    workspaceId: workspace.workspaceId,
                    signingKey: hex(rowAdmissionKey(row)),
                    genesis: hex(workspace.genesis),
                    lookupId,
                    requestId: `${ORIGINAL_REQUEST_PREFIX}${hex(admissionRecordHash(original.success)).slice(0, 32)}`,
                    record: original.success,
                  })
                );
                continue;
              }
              const signed = yield* Effect.result(workspace.sign(row));
              if (Result.isFailure(signed)) {
                if (refusesApproval(signed.failure)) return yield* Effect.fail(signed.failure);
                rememberDesktopE2eeFailure('account-pairing-sign', signed.failure);
                outcomes.set(workspace.workspaceId, 'not-admitted');
                continue;
              }
              yield* sql(
                store.insertAdmission({
                  workspaceId: workspace.workspaceId,
                  signingKey: hex(rowAdmissionKey(row)),
                  genesis: hex(workspace.genesis),
                  lookupId,
                  requestId: signed.success.requestId,
                  record: signed.success.record,
                })
              );
            }
            const toAppend: {
              workspace: AccountPairingApproverWorkspace;
              row: PairingRequestRow;
              journaled: AdmissionRow;
            }[] = [];
            for (const item of selected) {
              const { workspace, row } = item!;
              const journaled = yield* sql(admission(workspace.workspaceId, rowAdmissionKey(row)));
              // Not signed in this pass; its outcome is already recorded.
              if (!journaled) continue;
              toAppend.push({ workspace, row, journaled });
            }
            const isOriginal = (journaled: AdmissionRow) =>
              journaled.request_id.startsWith(ORIGINAL_REQUEST_PREFIX);
            const fresh = toAppend.filter(({ journaled }) => !isOriginal(journaled));
            const appendBatch = fresh[0]?.workspace.batch;
            const batchAppended =
              appendBatch &&
              fresh.length > 0 &&
              fresh.every((item) => item.workspace.batch === appendBatch)
                ? yield* Effect.result(
                    appendBatch.append(
                      fresh.map(({ workspace, row, journaled }) => ({
                        workspace,
                        requestId: journaled.request_id,
                        record: new Uint8Array(journaled.record),
                        credentialHash: row.credentialHash,
                        evidence: row.possessionEvidence,
                      }))
                    )
                  )
                : null;
            const appendedByWorkspace = yield* Effect.forEach(
              toAppend,
              ({ workspace, row, journaled }) =>
                Effect.map(
                  batchAppended &&
                    Result.isSuccess(batchAppended) &&
                    batchAppended.success.has(workspace.workspaceId)
                    ? Effect.succeed(batchAppended.success.get(workspace.workspaceId)!)
                    : isOriginal(journaled) && workspace.settleAppend
                      ? Effect.result(workspace.settleAppend(new Uint8Array(journaled.record)))
                      : Effect.result(
                          workspace.append(
                            journaled.request_id,
                            new Uint8Array(journaled.record),
                            row.credentialHash,
                            row.possessionEvidence
                          )
                        ),
                  (appended) => ({ workspace, row, journaled, appended })
                ),
              { concurrency: WORKSPACE_CONCURRENCY }
            );
            const committed: {
              workspace: AccountPairingApproverWorkspace;
              row: PairingRequestRow;
              journaled: AdmissionRow;
            }[] = [];
            for (const { workspace, row, journaled, appended } of appendedByWorkspace) {
              if (Result.isFailure(appended)) {
                // The host reports `admission-lost` only when the verified ledger holds
                // a different record in this original's slot: it can never commit, so
                // retire it and let a later approval sign once more after rechecks.
                const code =
                  appended.failure &&
                  typeof appended.failure === 'object' &&
                  'code' in appended.failure
                    ? appended.failure.code
                    : undefined;
                if (code === 'admission-lost')
                  yield* sql(
                    store.deleteAdmission(
                      workspace.workspaceId,
                      journaled.signing_key,
                      journaled.request_id
                    )
                  );
                outcomes.set(workspace.workspaceId, 'not-admitted');
                continue;
              }
              committed.push({ workspace, row, journaled });
            }
            // The admission is now in the verified ledger: the new device needs the
            // current epoch key from an existing device. Only this admitted device is
            // named; the port schedules it at once, so its first attempt runs alongside
            // the accesses below.
            const inlineRelay =
              found.relayed?.workspaces.some((item) => 'checkpoint' in item) === true;
            const preparedDeliveries = new Map<string, { id: string; frameHex: string }>();
            const firstPasses: Effect.Effect<void, never>[] = [];
            for (const { workspace, row, journaled } of committed) {
              if (inlineRelay && workspace.prepareDelivery) {
                const prepared = yield* Effect.result(
                  workspace.prepareDelivery(new Uint8Array(rowDeviceId(row)), journaled.request_id)
                );
                if (Result.isSuccess(prepared) && prepared.success) {
                  preparedDeliveries.set(workspace.workspaceId, prepared.success);
                  continue;
                }
                if (Result.isFailure(prepared))
                  rememberDesktopE2eeFailure('account-pairing-prepare-delivery', prepared.failure);
              }
              if (!workspace.deliverKeys) continue;
              const scheduled = yield* Effect.result(
                workspace.deliverKeys(new Uint8Array(rowDeviceId(row)), journaled.request_id)
              );
              if (Result.isFailure(scheduled))
                rememberDesktopE2eeFailure('account-pairing-key-delivery', scheduled.failure);
              else if (Effect.isEffect(scheduled.success)) firstPasses.push(scheduled.success);
            }
            // Every committed admission is delivered through the new device's verified
            // history (formats-v1 §17.2): no snapshot invitation is signed or relayed.
            const deliverable = committed;
            const withheld = [...outcomes.values()].includes('awaiting-delivery');
            if (withheld)
              for (const item of deliverable)
                outcomes.set(item.workspace.workspaceId, 'awaiting-delivery');
            if (deliverable.length > 0 && !withheld) {
              deliverable.sort((a, b) => (a.journaled.genesis < b.journaled.genesis ? -1 : 1));
              const approval = pairingApprovalOf(
                yield* fromResult(pairingRequestDigest(request), 'corrupt'),
                deliverable.map((item) => ({
                  genesis: item.workspace.genesis,
                  approver: approverOf(
                    new Uint8Array(item.journaled.record),
                    item.workspace.deviceId
                  ),
                  record: new Uint8Array(item.journaled.record),
                }))
              );
              const bytes = yield* fromResult(encodePairingApproval(approval), 'invalid-input');
              const tag = yield* fromResult(pairingApprovalTag(keys, approval), 'invalid-input');
              // Never publish an approval this device could not itself verify.
              if (Result.isFailure(verifyPairingApprovalTag(keys, approval, tag)))
                return yield* Effect.fail(fail('corrupt'));
              // Accesses run concurrently while the first key delivery attempts finish, so
              // the new device, woken by this publish, finds its key on first activation.
              // The wait is bounded and only observes: a slow, failed or hung attempt never
              // blocks, fails or withholds the publish, and is never interrupted by it.
              const firstDeliveries = Effect.forEach(firstPasses, (pass) => Effect.exit(pass), {
                concurrency: 'unbounded',
                discard: true,
              }).pipe(Effect.timeoutOption(firstKeyDeliveryWaitMs));
              const [accesses] = yield* Effect.all(
                [
                  Effect.forEach(deliverable, (item) => item.workspace.access(), {
                    concurrency: WORKSPACE_CONCURRENCY,
                  }),
                  firstDeliveries,
                ],
                { concurrency: 'unbounded' }
              );
              const invitations: E2eeAccountPairingRequests['publish']['invitations'] =
                deliverable.map((item, index) => ({
                  ...accesses[index]!,
                  genesisHash: item.journaled.genesis,
                  ...(inlineRelay ? { admissionRecordHex: hex(item.journaled.record) } : {}),
                  ...(preparedDeliveries.has(item.workspace.workspaceId)
                    ? { delivery: preparedDeliveries.get(item.workspace.workspaceId)! }
                    : {}),
                }));
              const published = yield* Effect.result(
                relay.publish({
                  lookupId,
                  approvalHex: hex(bytes),
                  approvalTagHex: hex(tag),
                  invitations,
                })
              );
              {
                const reply = (Result.isSuccess(published) ? published.success : null) as {
                  deliveredWorkspaces?: unknown;
                } | null;
                const delivered = new Set(
                  Array.isArray(reply?.deliveredWorkspaces)
                    ? reply.deliveredWorkspaces.filter((id): id is string => typeof id === 'string')
                    : []
                );
                for (const item of committed) {
                  if (!preparedDeliveries.has(item.workspace.workspaceId)) continue;
                  if (delivered.has(item.workspace.workspaceId)) {
                    if (item.workspace.delivered)
                      yield* Effect.result(
                        item.workspace.delivered(rowDeviceId(item.row), item.journaled.request_id)
                      );
                  } else if (item.workspace.deliverKeys)
                    yield* Effect.result(
                      item.workspace.deliverKeys(rowDeviceId(item.row), item.journaled.request_id)
                    );
                }
              }
              for (const item of deliverable)
                outcomes.set(
                  item.workspace.workspaceId,
                  Result.isSuccess(published) ? 'admitted' : 'awaiting-delivery'
                );
            }
            const result = selected.map((item) => ({
              workspaceId: item!.workspace.workspaceId,
              outcome: outcomes.get(item!.workspace.workspaceId) ?? ('not-admitted' as const),
            }));
            if (result.every((item) => item.outcome === 'admitted')) {
              yield* settle(lookupId, 'approver', 'approved');
              if (completedApprovals.size >= 32)
                completedApprovals.delete(completedApprovals.keys().next().value!);
              completedApprovals.set(lookupId, {
                requestId: options.requestId,
                scope,
                expiresAt: request.expiresAt,
                result: structuredClone({ workspaces: result }),
              });
            }
            return { workspaces: result } satisfies AccountPairingApproval;
          })
        )
      )
    );

  const declineAccountPairing = (options: { pairingString: string; requestId: string }) =>
    usingCode(options.pairingString, (secret) =>
      withKeys(secret, (keys) =>
        Effect.gen(function* () {
          const found = yield* authenticate(keys);
          if (!found) return yield* Effect.fail(fail('pairing-expired'));
          const signed = yield* sql(signedFor(found.lookupId));
          // A device that already signed for this request cannot take that back.
          if (signed > 0) return yield* Effect.fail(fail('pairing-used'));
          yield* settle(found.lookupId, 'approver', 'declined');
          yield* relay.decline(options.requestId);
          return undefined;
        })
      )
    );

  const one =
    <A extends unknown[], B, E, R>(work: (...args: A) => Effect.Effect<B, E, R>) =>
    (...args: A) =>
      serial.withPermit(work(...args));
  return {
    requestAccountPairing: one(requestAccountPairing),
    accountPairingRequest: one(accountPairingRequest),
    cancelAccountPairing: one(cancelAccountPairing),
    accountPairingCode,
    inspectAccountPairing: one(inspectAccountPairing),
    approveAccountPairing: one(approveAccountPairing),
    declineAccountPairing: one(declineAccountPairing),
  };
}
