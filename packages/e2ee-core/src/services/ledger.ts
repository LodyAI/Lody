import { Context, type Effect } from 'effect';
import type { GenesisHash, RecordHash, StateDigest } from '../internal/foundation/bytes';
import type { LedgerTip, LedgerView } from '../internal/ledger';
import type {
  LedgerFeedError,
  LedgerFeedState,
  LedgerReadPage,
} from '../internal/ledger/feed-page';
import type {
  BackendError,
  LedgerLogError,
  LedgerViewSourceError,
  LocalStoreError,
} from './errors';

/**
 * The remote append-only log that stores a workspace's signed ledger records.
 *
 * This is the only remote write the protocol depends on for authority, and it is
 * deliberately small: read the complete history, and append one record only if
 * the log still ends at `expected` (compare-and-swap).
 *
 * Contract for implementers:
 * - `read` returns every record from genesis in order, plus the head/count the
 *   log claims. The library re-verifies every signature and permission, so the
 *   log is trusted only for availability and for not hiding newer records.
 * - `appendCas` must append atomically if and only if the current tail equals
 *   `expected`; it must never append unconditionally. Appending the exact same
 *   bytes twice must be idempotent or rejected, never duplicated.
 * - Failures are {@link LedgerLogError}. An explicit self-service-rate-limited
 *   reason with retryAt promises this attempt was refused before CAS dispatch.
 *   Generic 429, timeout and transport failures make no such promise. Otherwise
 *   the library reads back to learn whether the original was committed.
 *
 * The Loro Streams adapter (`@lody/e2ee-core/adapters/loro-streams`) implements
 * this over a Durable Streams control stream.
 *
 * @category Backend ports
 */
export class LedgerLog extends Context.Service<
  LedgerLog,
  {
    /** Read original records from genesis and the claimed endpoint; failures are transport outcomes, not authority. */
    read(anchor: GenesisHash): Effect.Effect<
      {
        readonly records: readonly Uint8Array[];
        readonly checkpoint: LedgerTip;
      },
      LedgerLogError
    >;
    /** Read only the untrusted suffix after a genuine base; callers verify its endpoint and continuation. Optional for older adapters. */
    readFrom?(
      anchor: GenesisHash,
      base: LedgerView
    ): Effect.Effect<
      { readonly records: readonly Uint8Array[]; readonly checkpoint: LedgerTip },
      LedgerLogError
    >;
    /**
     * Atomically append at `expected`; only an explicitly typed pre-CAS quota refusal
     * establishes non-dispatch for this attempt. `evidence` is the exact off-ledger
     * possession evidence of an admission (tag 1/4) and null for every other record;
     * the writer verifies and retains it before the CAS and never appends it to the log.
     */
    appendCas(
      anchor: GenesisHash,
      expected: LedgerTip,
      record: Uint8Array,
      evidence: Uint8Array | null
    ): Effect.Effect<void, LedgerLogError>;
  }
>()('@lody/e2ee-core/LedgerLog') {}

/**
 * Position-addressed reads for checkpoint joins and catch-up (specs/e2ee/snapshot-join.md).
 * Everything returned is untrusted: the join workflow authenticates records against the entry
 * path's anchor and snapshots against the checkpoint's `stateDigest`.
 *
 * @category Backend ports
 */
export class LedgerJoinSource extends Context.Service<
  LedgerJoinSource,
  {
    /**
     * Up to `limit` (1..129) contiguous original records starting at `fromIndex` (fewer at the
     * tip), the server's advertised tip, and the {@link LedgerFeedSource} offset right after the
     * last returned record.
     */
    readRecords(
      fromIndex: number,
      limit: number
    ): Effect.Effect<
      {
        readonly records: readonly Uint8Array[];
        readonly tip: LedgerTip;
        readonly nextOffset: string;
      },
      LedgerLogError
    >;
    /** `SnapshotV7` bytes for `stateDigest`, received under `budget` bytes (formats-v1 §7.2). */
    readSnapshot(
      stateDigest: StateDigest,
      budget: number
    ): Effect.Effect<Uint8Array, LedgerLogError>;
  }
>()('@lody/e2ee-core/LedgerJoinSource') {}

/**
 * Paged, offset-addressed reads of the same ledger log, used to keep a local
 * verified feed up to date without re-downloading the whole history.
 *
 * Offsets are opaque tokens chosen by the log; the library never orders or
 * computes them. A page is untrusted input: every record is verified against
 * the already verified prefix before the feed advances.
 *
 * @category Backend ports
 */
export class LedgerFeedSource extends Context.Service<
  LedgerFeedSource,
  {
    /** Read after the opaque offset (`'-1'` starts at genesis); return an untrusted page or LedgerFeedError. */
    readAfter(
      offset: string,
      options?: { readonly maxRecords?: number }
    ): Effect.Effect<LedgerReadPage, LedgerFeedError>;
  }
>()('@lody/e2ee-core/LedgerFeedSource') {}

/**
 * Optional workspace-scoped RAM invalidation at a feed's verified publication boundary.
 * No callback runs for an unchanged head/count, a rejected page or transport-only progress.
 *
 * @category Application ports
 */
export class LedgerFeedInvalidation extends Context.Service<
  LedgerFeedInvalidation,
  {
    /** Synchronously retire dependent RAM grants without throwing or starting I/O.
     * Called after durable append, in the same non-yielding segment that publishes
     * the new verified view; it supplies no authority, keys or freshness. */
    invalidate(): void;
  }
>()('@lody/e2ee-core/LedgerFeedInvalidation') {}

/**
 * Supplies the newest genuine (library-verified) ledger view the application
 * has. Typically backed by a {@link LedgerFeedSource}-driven feed.
 *
 * Only views produced by this library's verifiers are accepted; the
 * `VerifiedLedger` workflow additionally rejects rollback and forks against the
 * last durably pinned checkpoint before any workflow acts on a view.
 *
 * @category Application ports
 */
export class LedgerViewSource extends Context.Service<
  LedgerViewSource,
  {
    /** Return the newest genuine view available; wrap expected source failures in LedgerViewSourceError. */
    current(): Effect.Effect<LedgerView, LedgerViewSourceError>;
  }
>()('@lody/e2ee-core/LedgerViewSource') {}

/**
 * A durable `upgrade-required` authorization halt (formats-v1 §4.5): the position and
 * hash of the record (or snapshot head) a genuine verification stopped at. Only a view
 * that verified exactly that record at that position lifts it.
 */
export interface UpgradeHalt {
  readonly position: number;
  readonly head: RecordHash;
}

/**
 * Durable local memory of the newest ledger checkpoint this device accepted.
 *
 * It is a rollback guard, not a permission certificate: after restart the
 * device refuses any ledger view that does not contain the pinned checkpoint.
 * `write` is only called with checkpoints that extend the previous pin.
 *
 * @category Local storage ports
 */
export class LedgerPinStore extends Context.Service<
  LedgerPinStore,
  {
    /** Read the last durable checkpoint, or `null` on first use; a read failure must not reset it. */
    read(): Effect.Effect<LedgerTip | null, LocalStoreError>;
    /** Atomically persist and verify the checkpoint; callers have already established continuation. */
    write(checkpoint: LedgerTip): Effect.Effect<void, LocalStoreError>;
    /** Optional bounded local observation journal. Absence retains strict current-key writes.
     * Bytes contain timing metadata only, never keys or ledger authority. CAS must be atomic,
     * binding-checked, durable and return false without mutation on a mismatch. */
    readonly writeGrace?: {
      /** Read an owned observation blob, or null on first use; failure is never absence. */
      read(): Effect.Effect<Uint8Array | null, LocalStoreError>;
      /** Replace only the exact prior blob (null means absent); success follows durable readback. */
      compareAndSet(
        expected: Uint8Array | null,
        next: Uint8Array
      ): Effect.Effect<boolean, LocalStoreError>;
    };
    /**
     * Durable {@link UpgradeHalt}. While set, `VerifiedLedger.current()` refuses, so no
     * workflow or host authorizes anything, even from an older verified view (a device
     * revoked after the declaration still looks active there). Every read returns the
     * persisted value, so all instances over the same store agree. It survives restarts
     * and cache rebuilds and is cleared only once a verified view contains the exact
     * record it names (an upgraded client). Never reset it from remote hints.
     */
    readonly upgradeRequired: {
      /** The earliest persisted halt, or `null` when verification never stopped; failure is
       * never absence. Later halts stay stored behind it. */
      read(): Effect.Effect<UpgradeHalt | null, LocalStoreError>;
      /** Persist the halt alongside any others, earlier or later; recording the same halt again
       * is a no-op. Success follows durable readback. */
      record(halt: UpgradeHalt): Effect.Effect<void, LocalStoreError>;
      /** Remove exactly this halt (same position and head), only after a verified view contains
       * the record it names. Other halts, including ones recorded since it was read, remain. */
      clear(halt: UpgradeHalt): Effect.Effect<void, LocalStoreError>;
    };
  }
>()('@lody/e2ee-core/LedgerPinStore') {}

/**
 * Original bytes of the record that published the current epoch: the genesis
 * record at epoch 0, otherwise the `publishEpoch` or
 * `removeMemberAndPublishEpoch` record for `view`'s epoch. Return `null` if it
 * is not available locally.
 *
 * The result is untrusted. The library only uses it to record this device's
 * own publication, and verifies it against `view` first. Typical
 * implementations scan the application's local ledger feed backwards.
 *
 * @category Application ports
 */
export class EpochPublicationSource extends Context.Service<
  EpochPublicationSource,
  {
    /** Return original publication bytes for `view`'s epoch, or `null`; callers authenticate them before use. */
    current(view: LedgerView): Effect.Effect<Uint8Array | null, LocalStoreError | BackendError>;
  }
>()('@lody/e2ee-core/EpochPublicationSource') {}

/** Final outcome of one ledger submission: the exact record was appended, or another record took its place. */
export type SubmissionOutcome = 'Committed' | 'Conflict';

/** A finished submission: its outcome and the exact original record bytes. */
export interface SubmissionResult {
  readonly outcome: SubmissionOutcome;
  readonly record: Uint8Array;
}

/**
 * State of the single in-flight submission of one workspace: the pending or
 * finished original record, its outcome once known, and the newest log
 * checkpoint observed while submitting (a local rollback guard).
 */
export interface SubmissionEntry {
  readonly record: Uint8Array | null;
  /** Exact possession evidence saved with an admission original; null otherwise. */
  readonly evidence: Uint8Array | null;
  readonly outcome: SubmissionOutcome | null;
  readonly checkpoint: LedgerTip | null;
}

/**
 * Durable journal of this device's ledger submissions, one slot per workspace.
 *
 * The original signed record is saved before the first append attempt, so a
 * crash or a lost response always retries the *same bytes* and learns the
 * outcome by reading the log back, never by re-signing. A finished result stays
 * until the application acknowledges it.
 *
 * Contract for implementers (each method is one atomic step):
 * - `prepare` stores `record` if empty and returns its unique creation revision;
 *   the same occupied original returns null; another record conflicts.
 * - Every `observe` increments the durable revision, including an unchanged pin,
 *   and returns the new revision before an append attempt. `rejectUnsent` clears
 *   only an unfinished exact record/checkpoint/revision and retains its pin.
 *   It is reserved for P09's freshly created, first-attempt quota refusal.
 * - `observe`/`finish` apply only while the slot still holds `record` with
 *   checkpoint `before` (else `conflict`), and must refuse an `after` that is
 *   shorter than `before`, or equally long with another head (`conflict`).
 *   `finish` keeps an already recorded outcome and refuses a different one.
 * - `acknowledge` clears a finished slot whose result equals `result` (else
 *   `conflict`) and keeps the checkpoint.
 *
 * @category Local storage ports
 */
export class SubmissionJournal extends Context.Service<
  SubmissionJournal,
  {
    /** Read the bound workspace's slot and retained checkpoint; an unused slot contains null fields. */
    load(anchor: GenesisHash): Effect.Effect<SubmissionEntry, LocalStoreError>;
    /** Persist the original and its evidence before I/O. Return the unique creation revision, or null for an identical occupied original (same evidence); anything else conflicts. */
    prepare(
      anchor: GenesisHash,
      record: Uint8Array,
      evidence: Uint8Array | null
    ): Effect.Effect<number | null, LocalStoreError>;
    /** Clear a freshly prepared, explicitly refused self-service original only if no competing attempt changed its revision. Preserve the checkpoint. */
    rejectUnsent(
      anchor: GenesisHash,
      record: Uint8Array,
      checkpoint: LedgerTip,
      revision: number
    ): Effect.Effect<boolean, LocalStoreError>;
    /** Record the observed checkpoint and advance/return the attempt revision, even when the checkpoint is unchanged. */
    observe(
      anchor: GenesisHash,
      record: Uint8Array,
      before: LedgerTip | null,
      after: LedgerTip
    ): Effect.Effect<number, LocalStoreError>;
    /** Atomically retain the terminal outcome and advance the pin only when record and `before` still match. */
    finish(
      anchor: GenesisHash,
      record: Uint8Array,
      outcome: SubmissionOutcome,
      before: LedgerTip | null,
      after: LedgerTip
    ): Effect.Effect<void, LocalStoreError>;
    /** Clear only the matching terminal result, retaining its pin; unfinished or mismatched results conflict. */
    acknowledge(
      anchor: GenesisHash,
      result: SubmissionResult
    ): Effect.Effect<void, LocalStoreError>;
  }
>()('@lody/e2ee-core/SubmissionJournal') {}

/**
 * Keeps the application's local verified feed current.
 *
 * `refresh()` selects the target checkpoint independently (never from the
 * feed's own claims) and reads the feed up to it, returning the new state;
 * `current()` returns the stored state without network work. Typically a
 * `LedgerFeedSource` pager driving `LedgerFeed.accept`, with the checkpoint
 * taken from a separately trusted source.
 *
 * @category Application ports
 */
export class LedgerSync extends Context.Service<
  LedgerSync,
  {
    /** Read the retained verified feed without network work; source-specific failures propagate to the application. */
    current(): Effect.Effect<LedgerFeedState, unknown>;
    /** Read and verify up to an independently chosen endpoint, then persist it; never trust a server-selected endpoint implicitly. */
    refresh(): Effect.Effect<LedgerFeedState, unknown>;
    /** Verify and persist an inline raw page through the existing feed owner. */
    ingest?(page: LedgerReadPage, checkpoint: LedgerTip): Effect.Effect<LedgerFeedState, unknown>;
  }
>()('@lody/e2ee-core/LedgerSync') {}
