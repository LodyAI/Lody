import type { MessageContent } from '../ai';

import type { HistoryAction } from './history-actions';
import type { SessionGoalMessage } from '../goal';
import type { PermissionOutcome, SessionHistoryChanges } from '../message';
import type { SessionHistoryChange } from '../schema';
import type { SessionId } from '../ids';
import type { HistoryImportInput } from './history-import';
import type { SessionSnapshotService } from './snapshot';
import type { SessionEntry, SessionDirectoryRow, SessionTurn, SessionTurnRead } from './domain';

export type SessionSubagentRun = NonNullable<
  Extract<MessageContent, { type: 'subagent_task' }>['run']
>;

// History reads and shared writes use domain DTOs rather than the storage schema.
// Ordinary commands propagate errors. Import and editable-tail replacement
// distinguish pre-write refusal from an unknown commit outcome; never retry the latter.

/**
 * An explicit field change. `set` with an explicit value, or `clear` to remove
 * the field from storage (and from the serialized shape). Never "undefined
 * means delete".
 */
export type SessionFieldChange<T> =
  | { readonly kind: 'set'; readonly value: T }
  | { readonly kind: 'clear' };

export const setFieldTo = <T>(value: T): SessionFieldChange<T> => ({ kind: 'set', value });

/**
 * Clear a field. Contextual typing makes `clearField()` usable as the change
 * argument without repeating the field's type.
 */
export const clearField = <T>(): SessionFieldChange<T> => ({ kind: 'clear' });

/**
 * Reopen (or create) the assistant turn for a (re)started execution. When the
 * turn already exists the adapter clears its terminal footprint
 * (`finished`/`endedAt`/`permissionWaitMs`) and fills missing provenance in one
 * conditional commit; unknown stored fields survive. When it does not exist the
 * adapter appends a fresh assistant turn.
 */
export type OpenAssistantTurnInput = {
  readonly turnId: string;
  readonly author?: SessionTurn['author'];
  /** Attached only when the stored turn has none (never overwrites a value). */
  readonly userTurnId?: string;
  /** Applied only when provided. */
  readonly modelInfo?: SessionTurn['modelInfo'];
  /** Timestamp for a freshly created turn. */
  readonly timestamp: string;
};

/**
 * Domain reasons a tail replacement is refused before any write.
 *  - `invalid_input` — the replacement is not a valid authored user turn.
 *  - `active_goal`   — the session has an active goal; replacement would discard it.
 *  - `stale_boundary`— the editable tail or its provider boundary changed since
 *                      the caller resolved it.
 *  - `unsupported`   — the backend cannot perform the guarded replacement.
 */
export type SessionEditableTailRejectionCode =
  | 'invalid_input'
  | 'active_goal'
  | 'stale_boundary'
  | 'unsupported';

export type SessionEditableTailRejection = {
  readonly code: SessionEditableTailRejectionCode;
  readonly issues?: readonly { readonly path: readonly PropertyKey[]; readonly code: string }[];
};

/**
 * Replace the editable tail user turn with `replacement`. The store re-locates
 * the tail and re-checks the session goal inside its own commit, so a change
 * that landed between the caller's eligibility check and this call is refused
 * (`stale_boundary` / `active_goal`) rather than silently overwritten. The
 * accepted result carries `previousUserTurnId` — the last user turn before the
 * replaced tail — which the caller's meta commit needs, plus the awaitable
 * `rollback` compensation that restores only the replaced range and retains rows
 * appended afterwards. Backends without the guarded-write rules reject with
 * `unsupported`.
 */
export type ReplaceEditableTailInput = {
  /** The user turn that must still be the last editable user turn. */
  readonly expectedUserTurnId: string;
  /**
   * The `acpTurnId` of the provider boundary preceding the tail. `undefined`
   * means the tail must have no preceding boundary (first message).
   */
  readonly expectedForkTurnId: string | undefined;
  /** The replacement user turn written at the tail position. */
  readonly replacement: SessionTurn;
  /**
   * Latest goal from session meta, consulted only when the history itself
   * carries no goal item. `null`/`undefined` means "no goal recorded".
   */
  readonly fallbackGoal?: SessionGoalMessage | null;
};

export type SessionEditableTailResult =
  | {
      readonly status: 'accepted';
      /** Last user turn before the replaced tail; the meta commit needs it. */
      readonly previousUserTurnId?: string;
      /**
       * Restore the replaced range only; retains rows appended afterwards.
       * Awaitable because a backend's compensation may need to reach durable
       * storage: the caller MUST `await` it (and handle a rejection) before it
       * persists its own follow-up state, or the two can interleave.
       */
      readonly rollback: () => Promise<void>;
    }
  | { readonly status: 'rejected'; readonly reason: SessionEditableTailRejection }
  | { readonly status: 'indeterminate'; readonly cause: unknown };

export const sessionTurnReadIsReady = (
  read: SessionTurnRead
): read is { state: 'ready'; turn: SessionTurn } => read.state === 'ready';

/** Membership changes carry either a shifted range or changed/affected identities;
 * content edits carry identities, including turns whose bodies are not cached. */
export type SessionDataChange =
  | {
      readonly kind: 'structure';
      readonly from?: number;
      readonly to?: number;
      readonly ids?: readonly string[];
    }
  | { readonly kind: 'changed'; readonly ids: readonly string[] };

export type SessionDataChangeListener = (change: SessionDataChange) => void;

/** Completed proposed plan locator carried in a server-indexed facts snapshot. */
export type SessionFactsProposedPlan = {
  readonly key: string;
  readonly entryId: string;
  readonly turnId: string;
};

/** Reference to a turn holding completed scheduling tool calls. */
export type SessionFactsScheduledTaskRef = {
  readonly turnId?: string;
  readonly timestamp?: string;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly items: readonly MessageContent[];
};

/**
 * Bounded, server-indexed session facts snapshot consumed by
 * `useSessionTurnFacts` without scanning every directory page or turn body.
 */
export type SessionTurnFactsSnapshot = {
  readonly latestGoal?: SessionGoalMessage | null;
  readonly latestProposedPlan?: SessionFactsProposedPlan | null;
  readonly pendingPermissionIds?: readonly string[];
  readonly scheduledTaskRefs?: readonly SessionFactsScheduledTaskRef[];
  readonly editedFileCount?: number;
  readonly latestModelInfo?: {
    readonly modelId?: string;
    readonly name?: string;
  } | null;
};

/** One bounded UTF-8 byte-range slice of a versioned turn field. */
export type SessionFieldRangeRead = {
  readonly turnId: string;
  readonly field: string;
  readonly version: string;
  /** Actual byte offset where `content` starts. */
  readonly startOffset: number;
  readonly content: string;
  /** Next unread byte offset, or `null` at end of field. */
  readonly nextOffset: number | null;
};

/** One bounded directory window from a backend with pagination. */
export type SessionHistoryDirectoryPage = {
  /** Optional owner-scoped checkpoint, negotiated separately from paging. */
  readonly checkpoint?: string;
  /** Present for position-addressed backends (Loro); omitted by ID-keyed backends (Roost). */
  readonly startPosition?: number;
  /** Present for position-addressed backends (Loro); omitted by ID-keyed backends (Roost). */
  readonly totalCount?: number;
  readonly rows: readonly SessionDirectoryRow[];
  readonly hasMoreOlder: boolean;
  /** Opaque backend cursor for the next page toward the beginning. */
  readonly cursor: string | null;
  /** Present on forward pages when more newer turns exist after this window. */
  readonly hasMoreNewer?: boolean;
  /** Opaque backend cursor for the next page toward the end. */
  readonly forwardCursor?: string | null;
};

/**
 * A gap-free read-and-subscribe. The initial directory is captured at the same
 * point the listener becomes live, so a consumer never has to choose between
 * "subscribe first and miss nothing" and "read first and see the latest": both
 * come from one operation.
 */
export interface SessionObservation {
  /** Directory rows already including every change at or after subscribe. */
  readonly initial: Promise<readonly SessionDirectoryRow[]>;
  /** Present when `initial` is a bounded latest window rather than the full directory. */
  readonly initialPage?: Promise<SessionHistoryDirectoryPage>;
  /** Idempotent. */
  unsubscribe(): void;
}

/** Narrow synchronous projection for metadata observers; never materializes bodies. */
export interface SessionModelSummaryReader {
  count(): number;
  readModelSummaryAt(position: number):
    | {
        role: string | undefined;
        modelInfo: { modelId: string | undefined; name: string | undefined };
        itemCount: number;
        planCount: number;
      }
    | undefined;
}

/** Authoritative reads. In-process storage returns synchronously; the display
 * cache also accepts delayed reads and fences their results against events. */
export interface SessionHistoryReader {
  /** Metadata snapshot supplied by the history owner. */
  readMetadata?():
    | readonly import('./domain').SessionHistoryMetadata[]
    | Promise<readonly import('./domain').SessionHistoryMetadata[]>;
  /** Raw slot count, including slots no domain turn owns. */
  count(): number | Promise<number>;
  /** Authoritative read of one raw slot. */
  readAt(position: number): SessionTurnRead | Promise<SessionTurnRead>;
  /** Authoritative read of one business turn id. */
  readTurn(turnId: string): SessionTurnRead | Promise<SessionTurnRead>;
  /** Authoritative batch read of business turn ids, preserving input order. */
  readTurns?(
    turnIds: readonly string[]
  ): readonly SessionTurnRead[] | Promise<readonly SessionTurnRead[]>;
  /** Display-only turn: run.items contains at most the latest step's small
   * summary, not a transcript. Never use this for export, copy, hashes or writes.
   * Long assistant turns can resolve nested fields on demand while the reader
   * is alive. Only recent bodies are retained. Use authoritative reads for snapshots.
   * Returned values may be structurally shared; treat them as read-only.
   * Advertise only together with readSubagentRun. */
  readTurnForDisplay?(turnId: string): SessionTurnRead | Promise<SessionTurnRead>;
  /**
   * The turn with only its items of `itemTypes`, in order: for a business-fact
   * derivation that reads nothing else of the body. Never use this for export,
   * copy, hashes, writes or display.
   */
  readTurnSelectingItems?(
    turnId: string,
    itemTypes: readonly string[]
  ): SessionTurnRead | Promise<SessionTurnRead>;
  /** Read exactly one run from its owning turn, preserving root ACP identity. */
  readSubagentRun?(
    turnId: string,
    sessionId: string,
    runId: string
  ): SessionSubagentRun | undefined | Promise<SessionSubagentRun | undefined>;
  /** Authoritative read of raw slots `[from, to)`. */
  readRange(
    from: number,
    to: number
  ): readonly SessionTurnRead[] | Promise<readonly SessionTurnRead[]>;
  /** Shallow identity/state for raw slots `[from, to)`; never a turn body. */
  readDirectory(
    from: number,
    to: number
  ): readonly SessionDirectoryRow[] | Promise<readonly SessionDirectoryRow[]>;
  getCheckpoint?(): Promise<string>;
  /** Native publication and its scoped checkpoint, read as one observation. */
  getPublication?(): Promise<{
    readonly checkpoint: string;
    readonly historyRevision: number;
    readonly historyCount?: number;
    readonly historyChange: SessionHistoryChange | null;
  }>;
  readChanges?(
    checkpoint: string,
    options?: { readonly withPatches?: true }
  ): Promise<SessionHistoryChanges>;
  /** Bounded commit observation; it owns no database transaction while waiting. */
  waitForChanges?(checkpoint: string, signal: AbortSignal): Promise<void>;
  /**
   * Optional per-request ceiling for directory page sizes (e.g. `128` for
   * canonical bounded Next views). Callers such as `acquireDirectory` clamp
   * requested limits to this value when set.
   */
  readonly maxDirectoryPageLimit?: number;
  /** Optional bounded server-indexed facts snapshot, avoiding full-history scans. */
  readSessionFacts?(): Promise<SessionTurnFactsSnapshot | null>;
  /** Optional O(1) directory page seek centered around/anchored on `turnId`. */
  readAnchorPage?(turnId: string, limit: number): Promise<SessionHistoryDirectoryPage | null>;
  /** Optional version-pinned bounded byte-range read for a long turn field. */
  readFieldRange?(input: {
    readonly turnId: string;
    readonly field: string;
    readonly offset: number;
    readonly maxBytes: number;
    readonly version?: string;
  }): Promise<SessionFieldRangeRead | null>;
  /** Latest bounded directory page for windowed-history backends. */
  readLatestDirectoryPage?(limit: number): Promise<SessionHistoryDirectoryPage>;
  /** Latest two rows plus the requested new tail body when available, in one read. */
  readAppend?(turnId: string): Promise<{
    readonly page: SessionHistoryDirectoryPage;
    readonly turn?: SessionTurn;
  }>;
  /** Bounded page immediately older than `cursor`. */
  readOlderDirectoryPage?(cursor: string, limit: number): Promise<SessionHistoryDirectoryPage>;
  /** Oldest bounded directory page for forward pagination. */
  readOldestDirectoryPage?(limit: number): Promise<SessionHistoryDirectoryPage>;
  /** Bounded page immediately newer than `cursor`. */
  readNewerDirectoryPage?(cursor: string, limit: number): Promise<SessionHistoryDirectoryPage>;
  /**
   * Compare physical ordering of two business turn ids. Returns `< 0` if `left`
   * precedes `right`, `0` if equal, `> 0` if `left` follows `right`, or `null`
   * when either turn is not present in the local replica.
   */
  compareTurnOrder?(leftTurnId: string, rightTurnId: string): Promise<number | null>;
  /**
   * One consistent full read of the stored history, detached. Export/replay/hash
   * use this instead of stitching `count()` plus `readRange()` across a changing
   * source. It is a read capability, not copy provenance: a stored copy still
   * goes through the opaque snapshot handle.
   */
  readAll(): SessionEntry[] | Promise<SessionEntry[]>;
  /** One observation of a user turn's output: user scalars, its first linked
   * assistant body, and later system notices only when the user failed.
   * Never materialize unrelated history bodies or join separate async reads. */
  readTurnOutput(userTurnId: string): SessionEntry[] | Promise<SessionEntry[]>;
  /** Live observation with a gap-free initial directory. */
  observe(listener: SessionDataChangeListener): SessionObservation;
}

export interface SessionHistoryCommands {
  applyHistoryAction(action: HistoryAction): Promise<SessionActionResult>;
  /** Append a new turn. Rejects invalid input before touching storage. */
  appendTurn(turn: SessionTurn): Promise<void>;
  /** Replace an existing turn by business id. */
  replaceTurn(turnId: string, turn: SessionTurn): Promise<void>;
  /** Answer a permission request located by request id (optionally in one turn). */
  respondPermission(
    requestId: string,
    outcome: PermissionOutcome,
    options?: { readonly turnId?: string }
  ): Promise<boolean>;
  /**
   * Replace the editable tail user turn. The eligibility rule (last editable
   * user turn, delivered non-steer, with its provider boundary) and the
   * active-goal guard are applied once in `planner.ts` and re-checked here
   * against the turns read at commit time, so a change that landed after the
   * caller's own eligibility check is refused, not overwritten. On acceptance
   * the caller MUST `await` the returned compensation before persisting its own
   * follow-up state. Backends without guarded-write compensation reject with
   * `unsupported`.
   */
  replaceEditableTail(input: ReplaceEditableTailInput): Promise<SessionEditableTailResult>;
  /** Import inputs are data. The store rechecks history/cursor conflicts at commit
   * time and binds the stored baseline and cursor to that same write. */
  applyHistoryImport(input: HistoryImportInput): Promise<SessionImportResult>;
}

export type SessionInputAcceptanceResult =
  | {
      readonly status: 'accepted';
      readonly turnId: string;
      readonly active: boolean;
      /**
       * True when accepted directly into the local browser Roost replica.
       * Callers gate fast-path dispatch RPC on `waitForUploadAck` and update
       * `latestUserMsgId` locally.
       */
      readonly localReplica?: boolean;
      /** Resolves true once the local replica's upload has been ACKed by Streams. */
      readonly waitForUploadAck?: (timeoutMs?: number, signal?: AbortSignal) => Promise<boolean>;
    }
  | { readonly status: 'unobserved' };

/** Owner receipt for immutable user input, independent of mutable history state. */
export interface SessionInputAcceptance {
  /** The renderer capability is bound to this owner, independently of mutable metadata. */
  readonly targetMachineId?: string;
  accept(entry: SessionTurn, assertCurrent?: () => void): Promise<SessionInputAcceptanceResult>;
  /** Negotiated owner-side history acceptance and ordinary dispatch handoff. */
  acceptAndDispatch?(
    entry: SessionTurn,
    assertCurrent?: () => void
  ): Promise<SessionInputAcceptanceResult>;
  lookup(entry: SessionTurn): Promise<SessionInputAcceptanceResult>;
}

export interface SessionData {
  readonly inputAcceptance?: SessionInputAcceptance;
  readonly sessionId: SessionId;
  readonly history: SessionHistoryReader;
  readonly commands: SessionHistoryCommands;
  readonly snapshots: SessionSnapshotService;
}

export type SessionImportResult =
  | { readonly status: 'accepted'; readonly appended: number }
  | {
      readonly status: 'rejected';
      readonly reason: {
        readonly code: string;
        readonly issues?: readonly { path: readonly PropertyKey[]; code: string }[];
      };
    }
  | { readonly status: 'indeterminate'; readonly cause: unknown };

export type SessionActionResult = {
  readonly matched?: boolean;
};
