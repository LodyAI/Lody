import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { MAX_DERIVED_TURNS_PER_ORIGIN } from './derivation-limits';

const timestamp = z.number().int().nonnegative().safe();
const isExists = (cause: unknown) =>
  cause instanceof Error && 'code' in cause && cause.code === 'EEXIST';
const isEmptyDatabase = (db: Database.Database) =>
  db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get() === undefined;

const keySchema = z.object({
  genesis: z.string().min(1),
  workspaceId: z.string().min(1),
  targetMachineId: z.string().min(1),
  requestId: z.string().min(1),
});
const requestSchema = keySchema.extend({
  requester: z.string().min(1),
  expiresAt: z.number().int().nonnegative().safe(),
  frame: z.instanceof(Uint8Array).refine((bytes) => bytes.byteLength > 0),
});
const rowSchema = z.object({
  requester: z.string().min(1),
  expires_at: z.number().int().nonnegative().safe(),
  frame: z.instanceof(Uint8Array),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  state: z.enum(['received', 'started', 'completed']),
  claim: z.string().nullable(),
  outcome: z.instanceof(Uint8Array).nullable(),
  outcome_digest: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
});
const responseSchema = z.object({
  index: z.number().int().nonnegative().safe(),
  frame: z.instanceof(Uint8Array).refine((bytes) => bytes.byteLength > 0),
});
const responseRowSchema = z.object({
  frame: z.instanceof(Uint8Array),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
});
const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const forkConflictKeySchema = z.object({
  workspaceId: z.string().min(1),
  genesis: hex64,
  conflictSignerDeviceId: hex64,
  conflictPosition: z.number().int().nonnegative().safe(),
  localHead: hex64,
  claimedHead: hex64,
});
const forkConflictInputSchema = forkConflictKeySchema.extend({
  ownerMembership: z.boolean(),
  evidence: z.instanceof(Uint8Array).refine((bytes) => bytes.byteLength > 0),
});
const forkConflictResolveSchema = forkConflictKeySchema.extend({
  resolution: z.instanceof(Uint8Array).refine((bytes) => bytes.byteLength > 0),
});
const forkConflictRowSchema = z.object({
  workspace_id: z.string().min(1),
  genesis: hex64,
  conflict_signer_device_id: hex64,
  conflict_position: z.number().int().nonnegative().safe(),
  local_head: hex64,
  claimed_head: hex64,
  owner_membership: z.union([z.literal(0), z.literal(1)]),
  status: z.enum(['pending', 'resolved']),
  evidence: z.instanceof(Uint8Array),
  resolution: z.instanceof(Uint8Array).nullable(),
  recorded_at: timestamp,
  resolved_at: timestamp.nullable(),
});

export type ForkConflictKey = z.infer<typeof forkConflictKeySchema>;
export type ForkConflictInput = z.infer<typeof forkConflictInputSchema>;
export type ForkConflictRecord = ForkConflictKey & {
  readonly ownerMembership: boolean;
  readonly status: 'pending' | 'resolved';
  readonly evidence: Uint8Array;
  readonly resolution: Uint8Array | null;
  readonly recordedAt: number;
  readonly resolvedAt: number | null;
};

const pendingLedgerClaimKeySchema = z.object({
  workspaceId: z.string().min(1),
  genesis: hex64,
  signerDeviceId: hex64,
  ledgerPosition: z.number().int().nonnegative().safe(),
  claimedHead: hex64,
  localProjectId: z.string().min(1).optional(),
});
const pendingLedgerClaimInputSchema = pendingLedgerClaimKeySchema.extend({
  reason: z.enum(['behind', 'before-anchor', 'pending-verification']),
  verifiedLocalHead: hex64.optional(),
  evidence: z.instanceof(Uint8Array).refine((bytes) => bytes.byteLength > 0),
});
const pendingLedgerClaimRowSchema = z.object({
  workspace_id: z.string().min(1),
  genesis: hex64,
  signer_device_id: hex64,
  ledger_position: z.number().int().nonnegative().safe(),
  claimed_head: hex64,
  reason: z.enum(['behind', 'before-anchor', 'pending-verification']),
  local_project_id: z.string().nullable(),
  verified_local_head: hex64.nullable(),
  evidence: z.instanceof(Uint8Array),
  recorded_at: timestamp,
});
export type PendingLedgerClaimKey = z.infer<typeof pendingLedgerClaimKeySchema>;
export type PendingLedgerClaimInput = z.infer<typeof pendingLedgerClaimInputSchema>;
export type PendingLedgerClaimRecord = PendingLedgerClaimKey & {
  readonly reason: 'behind' | 'before-anchor' | 'pending-verification';
  readonly localProjectId: string | undefined;
  readonly verifiedLocalHead: string | undefined;
  readonly evidence: Uint8Array;
  readonly recordedAt: number;
};

export type RealtimeRequestKey = z.infer<typeof keySchema>;
/** Internal host input only. The caller must independently verify and authorize the frame. */
export type RealtimeJournalRequest = z.infer<typeof requestSchema>;
export type RealtimeJournalRecord = RealtimeJournalRequest & {
  readonly digest: string;
} & (
    | { readonly state: 'received' }
    | { readonly state: 'uncertain'; readonly outcomeStatus: 'unknown' }
    | { readonly state: 'completed'; readonly outcome: Uint8Array }
  );

const permitBrand: unique symbol = Symbol('RealtimeStartPermit');
export type RealtimeStartPermit = { readonly [permitBrand]: true };

export class RealtimeJournalError extends Error {
  constructor(
    readonly code:
      | 'storage'
      | 'clock_skew'
      | 'unsupported_schema'
      | 'reset_required'
      | 'journal_reset'
      | 'archived_request'
      | 'request_keys_unreadable'
      | 'identity_conflict'
      | 'missing'
      | 'permit'
      | 'outcome_conflict'
      | 'response_conflict'
      | 'response_gap',
    cause?: unknown,
    readonly archivePath?: string
  ) {
    super(
      code === 'clock_skew'
        ? 'E2EE realtime journal: local clock or retained clock floor is more than 10 minutes ahead of trusted time. Correct your system clock; if already correct, reset the local execution log.'
        : code === 'request_keys_unreadable'
          ? 'E2EE realtime journal: Cannot safely reset: current request identities cannot be read. Preserve the original journal and restore its request-key evidence before retrying.'
          : `E2EE realtime journal: ${code}${archivePath !== undefined ? `; evidence: ${archivePath}; run lody e2ee journal reset --file <journal>` : ''}`,
      { cause }
    );
    this.name = 'RealtimeJournalError';
  }
}

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const sameBytes = (left: Uint8Array, right: Uint8Array) => Buffer.from(left).equals(right);
const copyRequest = (input: RealtimeJournalRequest): RealtimeJournalRequest => {
  const parsed = requestSchema.parse(input);
  return { ...parsed, frame: Uint8Array.from(parsed.frame) };
};
const keyValues = (key: RealtimeRequestKey) => [
  key.genesis,
  key.workspaceId,
  key.targetMachineId,
  key.requestId,
];
const whereKey = 'genesis = ? AND workspace_id = ? AND target_machine_id = ? AND request_id = ?';
// The position is a local storage slot, not an application wire sequence field.
const responseTable = `CREATE TABLE realtime_responses (
  genesis TEXT NOT NULL, workspace_id TEXT NOT NULL,
  target_machine_id TEXT NOT NULL, request_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK(typeof(position) = 'integer' AND position >= 0),
  frame BLOB NOT NULL, digest TEXT NOT NULL,
  PRIMARY KEY (genesis, workspace_id, target_machine_id, request_id, position),
  FOREIGN KEY (genesis, workspace_id, target_machine_id, request_id)
    REFERENCES realtime_requests (genesis, workspace_id, target_machine_id, request_id)
) WITHOUT ROWID`;

/**
 * Host-only persistence leaf shared by transport receipts and the userTurnId
 * execution gate. A started row is never made runnable again, including after
 * crash/reopen. Callers establish authority independently before claiming.
 */
export class RealtimeJournal {
  private readonly permits = new WeakMap<
    RealtimeStartPermit,
    {
      request: RealtimeJournalRequest;
      claim: string;
      outcome?: Uint8Array;
      pendingResponse?: { index: number; frame: Uint8Array };
    }
  >();
  private readonly pendingClose = new Map<Database.Database, unknown>();
  private readonly cleanupErrors: unknown[] = [];
  private readonly memoryPendingAcks = new Map<
    string,
    { permit: RealtimeStartPermit; ackJson: string }
  >();
  private readonly memoryPendingResponses = new Map<
    string,
    { permit: RealtimeStartPermit; frame: Uint8Array }
  >();
  private readonly reservedPendingSlots = new Map<string, symbol>();

  private journalId?: string;

  constructor(
    private readonly filename: string,
    private readonly now: () => number,
    private readonly options: { readonly trustedNow?: () => number | undefined } = {}
  ) {}

  /** Explicit first provisioning only. Restart/open must use the constructor. */
  static create(
    filename: string,
    now: () => number,
    options: { readonly trustedNow?: () => number | undefined } = {}
  ): RealtimeJournal {
    try {
      mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
      const fd = openSync(filename, 'wx', 0o600);
      closeSync(fd);
    } catch (cause) {
      throw new RealtimeJournalError('storage', cause);
    }
    const journal = new RealtimeJournal(filename, now, options);
    journal.withDatabase(() => undefined);
    return journal;
  }

  /** Diagnostic causes stay in the host; consuming them does not release failed handles. */
  takeCleanupErrors(): unknown[] {
    return this.cleanupErrors.splice(0);
  }

  retryCleanup(): void {
    for (const db of this.pendingClose.keys()) {
      if (this.closeDatabase(db).closed) this.pendingClose.delete(db);
      else break; // Keep the control lock until the earlier main handle closes.
    }
  }

  private closeDatabase(
    db: Database.Database
  ): { closed: true } | { closed: false; cause: unknown } {
    try {
      if (db.open) db.close();
      return { closed: true };
    } catch (cause) {
      const original = this.pendingClose.has(db) ? this.pendingClose.get(db) : cause;
      this.pendingClose.set(db, original);
      if (this.cleanupErrors.length === 0) this.cleanupErrors.push(original);
      return { closed: false, cause: original };
    }
  }

  /** Adapter opens hold a shared control lock; reset/rename requires exclusive access.
   * Locks are released on process death.
   * Never remove this control file: its retired IDs prevent replay across resets. */
  private withControl<A>(body: (control: Database.Database) => A, exclusive = true): A {
    this.retryCleanup();
    if (this.pendingClose.size > 0)
      throw new RealtimeJournalError('storage', this.pendingClose.values().next().value);
    let control: Database.Database | undefined;
    try {
      const lockPath = `${this.filename}.control.sqlite`;
      try {
        closeSync(openSync(lockPath, 'wx', 0o600));
      } catch (cause) {
        if (!isExists(cause)) throw cause;
      }
      control = new Database(lockPath, { timeout: 0, fileMustExist: true });
      const database = control;
      database.pragma('synchronous = FULL');
      database.exec(exclusive ? 'BEGIN EXCLUSIVE' : 'BEGIN DEFERRED');
      const version = database.pragma('user_version', { simple: true });
      if (version === 0 && isEmptyDatabase(database)) {
        database.exec(`CREATE TABLE retired_requests (identity TEXT PRIMARY KEY) WITHOUT ROWID;
          CREATE TABLE pending_reset (id INTEGER PRIMARY KEY CHECK(id = 1),
            archive_path TEXT NOT NULL, replacement_id TEXT NOT NULL, reason TEXT NOT NULL);
          PRAGMA user_version = 1;`);
      } else if (
        version !== 1 &&
        version !== 2 &&
        version !== 3 &&
        version !== 4 &&
        version !== 5 &&
        version !== 6 &&
        version !== 7
      )
        throw new Error('Unsupported realtime journal control store');
      if (version === 0 || version === 1) {
        database.exec(`CREATE TABLE IF NOT EXISTS derived_claims (
          genesis TEXT NOT NULL, workspace_id TEXT NOT NULL,
          origin_session_id TEXT NOT NULL, origin_turn_id TEXT NOT NULL,
          request_identity TEXT NOT NULL,
          PRIMARY KEY (genesis, workspace_id, origin_session_id, origin_turn_id, request_identity)
        ) WITHOUT ROWID; PRAGMA user_version = 2;`);
      }
      if (version === 0 || version === 1 || version === 2) {
        database.exec(`CREATE TABLE IF NOT EXISTS fork_conflicts (
          workspace_id TEXT NOT NULL,
          genesis TEXT NOT NULL,
          conflict_signer_device_id TEXT NOT NULL,
          conflict_position INTEGER NOT NULL CHECK(typeof(conflict_position) = 'integer' AND conflict_position >= 0),
          local_head TEXT NOT NULL,
          claimed_head TEXT NOT NULL,
          owner_membership INTEGER NOT NULL CHECK(owner_membership IN (0, 1)),
          status TEXT NOT NULL CHECK(status IN ('pending', 'resolved')),
          evidence BLOB NOT NULL,
          resolution BLOB,
          recorded_at INTEGER NOT NULL,
          resolved_at INTEGER,
          PRIMARY KEY (workspace_id, genesis, conflict_signer_device_id, conflict_position, local_head, claimed_head),
          CHECK ((status = 'pending' AND resolution IS NULL AND resolved_at IS NULL)
            OR (status = 'resolved' AND resolution IS NOT NULL AND resolved_at IS NOT NULL))
        ) WITHOUT ROWID; PRAGMA user_version = 3;`);
      }
      if (version === 0 || version === 1 || version === 2 || version === 3) {
        database.exec(`CREATE TABLE IF NOT EXISTS pending_ledger_claims (
          workspace_id TEXT NOT NULL,
          genesis TEXT NOT NULL,
          signer_device_id TEXT NOT NULL,
          ledger_position INTEGER NOT NULL CHECK(typeof(ledger_position) = 'integer' AND ledger_position >= 0),
          claimed_head TEXT NOT NULL,
          reason TEXT NOT NULL CHECK(reason IN ('behind', 'before-anchor', 'pending-verification')),
          local_project_id TEXT,
          evidence BLOB NOT NULL,
          recorded_at INTEGER NOT NULL,
          PRIMARY KEY (workspace_id, genesis, signer_device_id, ledger_position, claimed_head)
        ) WITHOUT ROWID; PRAGMA user_version = 4;`);
      }
      if (version === 0 || version === 1 || version === 2 || version === 3 || version === 4) {
        database.exec(`CREATE TABLE IF NOT EXISTS fork_backfill_progress (
          workspace_id TEXT NOT NULL,
          genesis TEXT NOT NULL,
          target_position INTEGER NOT NULL CHECK(typeof(target_position) = 'integer' AND target_position >= 0),
          next_index INTEGER NOT NULL CHECK(typeof(next_index) = 'integer' AND next_index >= 0),
          cursor TEXT,
          verified_hashes_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (workspace_id, genesis, target_position)
        ) WITHOUT ROWID; PRAGMA user_version = 5;`);
      }
      if (version < 6) {
        const columns = database
          .prepare('PRAGMA table_info(pending_ledger_claims)')
          .all() as Array<{ name?: string }>;
        if (!columns.some((col) => col.name === 'verified_local_head')) {
          database.exec('ALTER TABLE pending_ledger_claims ADD COLUMN verified_local_head TEXT;');
        }
        database.exec('PRAGMA user_version = 6;');
      }
      if (version < 7) {
        database.exec(`CREATE TABLE pending_ledger_claims_v7 (
          workspace_id TEXT NOT NULL,
          genesis TEXT NOT NULL,
          signer_device_id TEXT NOT NULL,
          ledger_position INTEGER NOT NULL CHECK(typeof(ledger_position) = 'integer' AND ledger_position >= 0),
          claimed_head TEXT NOT NULL,
          local_project_id TEXT NOT NULL DEFAULT '',
          reason TEXT NOT NULL CHECK(reason IN ('behind', 'before-anchor', 'pending-verification')),
          verified_local_head TEXT,
          evidence BLOB NOT NULL,
          recorded_at INTEGER NOT NULL,
          PRIMARY KEY (workspace_id, genesis, signer_device_id, ledger_position, claimed_head, local_project_id)
        ) WITHOUT ROWID;
        INSERT INTO pending_ledger_claims_v7 (
          workspace_id, genesis, signer_device_id, ledger_position, claimed_head,
          local_project_id, reason, verified_local_head, evidence, recorded_at
        ) SELECT workspace_id, genesis, signer_device_id, ledger_position, claimed_head,
          COALESCE(local_project_id, ''), reason, verified_local_head, evidence, recorded_at
        FROM pending_ledger_claims;
        DROP TABLE pending_ledger_claims;
        ALTER TABLE pending_ledger_claims_v7 RENAME TO pending_ledger_claims;
        PRAGMA user_version = 7;`);
      }
      const result = body(database);
      // A confirmed main commit stays successful even if its handle cannot close.
      // Retain the mutex with it so another owner cannot rename an open database.
      if (this.pendingClose.size === 0) database.exec('COMMIT');
      return result;
    } catch (cause) {
      if (cause instanceof RealtimeJournalError) throw cause;
      throw new RealtimeJournalError('storage', cause);
    } finally {
      if (control) {
        if (this.pendingClose.size > 0) {
          this.pendingClose.set(control, this.pendingClose.values().next().value);
        } else this.closeDatabase(control); // close also rolls back failed transactions.
      }
    }
  }

  /** Rename/provision steps require confirmed close; retain original operation failures. */
  private withClosedDatabase<A>(body: (db: Database.Database) => A): A {
    const db = new Database(this.filename, { fileMustExist: true, timeout: 0 });
    let result: A;
    try {
      result = body(db);
    } catch (cause) {
      this.closeDatabase(db);
      throw cause;
    }
    const closed = this.closeDatabase(db);
    if (!closed.closed) throw new RealtimeJournalError('storage', closed.cause);
    return result;
  }

  private pendingReset(control: Database.Database) {
    const row = control
      .prepare('SELECT archive_path, replacement_id, reason FROM pending_reset WHERE id = 1')
      .get();
    return row === undefined
      ? null
      : z
          .object({
            archive_path: z.string(),
            replacement_id: z.string(),
            reason: z.enum(['reset', 'unsupported']),
          })
          .parse(row);
  }

  /** Explicit local operation. Stop execution/dispatch owners before calling.
   * Durable intent precedes rename; retry completes an interrupted reset. */
  reset(): { archivePath: string } {
    try {
      this.stageReset('reset');
    } catch (cause) {
      if (!(cause instanceof RealtimeJournalError) || cause.code !== 'unsupported_schema')
        throw cause;
      this.stageReset('unsupported');
    }
    return this.completeReset(true);
  }

  private stageReset(reason: 'reset' | 'unsupported'): void {
    this.withControl((control) => {
      if (this.pendingReset(control)) return;
      this.withClosedDatabase((db) => {
        if (reason === 'unsupported') {
          let unsupported = false;
          try {
            this.ensureSchema(db);
          } catch (cause) {
            if (!(cause instanceof RealtimeJournalError) || cause.code !== 'unsupported_schema')
              throw cause;
            unsupported = true;
          }
          if (!unsupported) throw new RealtimeJournalError('journal_reset');
        }
        if (reason === 'reset') this.ensureSchema(db);
        // Schema usability and request-key evidence are independent. Even an
        // incomplete current store must retire its IDs before it can be archived.
        if (db.pragma('user_version', { simple: true }) === 3) {
          const retire = control.prepare('INSERT OR IGNORE INTO retired_requests VALUES (?)');
          for (const key of this.readCurrentRequestKeys(db))
            retire.run(digest(Buffer.from(JSON.stringify(keyValues(key)))));
        }
        const replacementId = randomUUID();
        control
          .prepare('INSERT INTO pending_reset VALUES (1, ?, ?, ?)')
          .run(`${this.filename}.archive-${randomUUID()}`, replacementId, reason);
      });
    });
  }

  private *readCurrentRequestKeys(db: Database.Database): Generator<RealtimeRequestKey> {
    try {
      for (const row of db
        .prepare(`SELECT genesis, workspace_id AS workspaceId,
        target_machine_id AS targetMachineId, request_id AS requestId FROM realtime_requests`)
        .iterate())
        yield keySchema.parse(row);
    } catch (cause) {
      throw new RealtimeJournalError('request_keys_unreadable', cause);
    }
  }

  private completeReset(createReplacement: boolean): { archivePath: string } {
    return this.withControl((control) => {
      const pending = this.pendingReset(control);
      if (!pending) throw new RealtimeJournalError('storage');
      if (!existsSync(pending.archive_path)) {
        this.withClosedDatabase((db) => {
          // Native recovery/checkpoint must finish before renaming. Refuse a
          // busy external reader/writer; never split a WAL/hot journal pair.
          if (db.pragma('journal_mode = DELETE', { simple: true }) !== 'delete')
            throw new RealtimeJournalError('storage');
          db.transaction(() => undefined).exclusive();
        });
        renameSync(this.filename, pending.archive_path);
      }
      if (createReplacement) {
        if (!existsSync(this.filename)) closeSync(openSync(this.filename, 'wx', 0o600));
        this.withClosedDatabase((db) => {
          this.initializeEmpty(db, pending.replacement_id);
          this.ensureSchema(db);
          const id = z
            .object({ id: z.string() })
            .parse(db.prepare('SELECT id FROM realtime_identity').get()).id;
          if (id !== pending.replacement_id) throw new RealtimeJournalError('journal_reset');
        });
        control.prepare('DELETE FROM pending_reset WHERE id = 1').run();
      }
      return { archivePath: pending.archive_path };
    });
  }

  private withDatabase<A>(body: (db: Database.Database, control: Database.Database) => A): A {
    try {
      return this.withControl((control) => {
        const pending = this.pendingReset(control);
        if (pending)
          throw new RealtimeJournalError('reset_required', undefined, pending.archive_path);
        let db: Database.Database | undefined;
        try {
          db = new Database(this.filename, { timeout: 0, fileMustExist: true });
          this.initializeEmpty(db);
          this.ensureSchema(db);
          const id = z
            .object({ id: z.string() })
            .parse(db.prepare('SELECT id FROM realtime_identity').get()).id;
          if (this.journalId !== undefined && id !== this.journalId)
            throw new RealtimeJournalError('journal_reset');
          this.journalId = id;
          chmodSync(this.filename, 0o600);
          db.pragma('synchronous = FULL');
          db.pragma('foreign_keys = ON');
          return body(db, control);
        } finally {
          if (db) this.closeDatabase(db);
        }
      }, false);
    } catch (cause) {
      if (cause instanceof RealtimeJournalError && cause.code === 'unsupported_schema') {
        if (this.pendingClose.size > 0) throw cause;
        this.stageReset('unsupported');
        const { archivePath } = this.completeReset(false);
        throw new RealtimeJournalError('unsupported_schema', cause, archivePath);
      }
      throw cause;
    }
  }

  private initializeEmpty(db: Database.Database, id: string = randomUUID()): void {
    // BEGIN IMMEDIATE serializes interrupted-first-create recovery. SQLite reads
    // the schema after native rollback; only version zero with no objects is empty.
    if (db.pragma('user_version', { simple: true }) !== 0 || !isEmptyDatabase(db)) return;
    db.pragma('synchronous = FULL');
    db.transaction(() => {
      if (db.pragma('user_version', { simple: true }) !== 0 || !isEmptyDatabase(db)) return;
      db.exec(`CREATE TABLE realtime_requests (
        genesis TEXT NOT NULL, workspace_id TEXT NOT NULL,
        target_machine_id TEXT NOT NULL, request_id TEXT NOT NULL,
        requester TEXT NOT NULL, expires_at INTEGER NOT NULL,
        frame BLOB NOT NULL, digest TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('received', 'started', 'completed')),
        claim TEXT, outcome BLOB, outcome_digest TEXT,
        PRIMARY KEY (genesis, workspace_id, target_machine_id, request_id),
        CHECK ((state = 'received' AND claim IS NULL AND outcome IS NULL AND outcome_digest IS NULL)
          OR (state = 'started' AND claim IS NOT NULL AND outcome IS NULL AND outcome_digest IS NULL)
          OR (state = 'completed' AND claim IS NOT NULL AND outcome IS NOT NULL AND outcome_digest IS NOT NULL))
      ) WITHOUT ROWID;
      CREATE TABLE realtime_clock (
        genesis TEXT NOT NULL, workspace_id TEXT NOT NULL, observed_at INTEGER NOT NULL,
        PRIMARY KEY (genesis, workspace_id)
      ) WITHOUT ROWID;
      CREATE TABLE realtime_identity (id TEXT PRIMARY KEY) WITHOUT ROWID;
      ${responseTable}; PRAGMA user_version = 3;`);
      db.prepare('INSERT INTO realtime_identity VALUES (?)').run(id);
    }).immediate();
  }

  private ensureSchema(db: Database.Database): void {
    const version = db.pragma('user_version', { simple: true });
    if (version !== 3) throw new RealtimeJournalError('unsupported_schema');
    try {
      db.prepare(`SELECT genesis, workspace_id, target_machine_id, request_id,
      requester, expires_at, frame, digest, state, claim, outcome, outcome_digest
      FROM realtime_requests LIMIT 0`).all();
      db.prepare('SELECT genesis, workspace_id, observed_at FROM realtime_clock LIMIT 0').all();
      db.prepare('SELECT id FROM realtime_identity LIMIT 0').all();
      // No schema migration or evidence repair. SQLite owns native recovery.
      db.prepare(`SELECT genesis, workspace_id, target_machine_id, request_id,
      position, frame, digest FROM realtime_responses LIMIT 0`).all();
    } catch (cause) {
      if (
        cause instanceof Error &&
        'code' in cause &&
        cause.code === 'SQLITE_ERROR' &&
        (cause.message.startsWith('no such table: ') ||
          cause.message.startsWith('no such column: '))
      )
        throw new RealtimeJournalError('unsupported_schema', cause);
      throw cause;
    }
  }

  private readRow(db: Database.Database, key: RealtimeRequestKey) {
    const raw = db
      .prepare(`SELECT requester, expires_at, frame, digest, state, claim, outcome, outcome_digest
        FROM realtime_requests WHERE ${whereKey}`)
      .get(...keyValues(key));
    if (raw === undefined) return null;
    const row = rowSchema.parse(raw);
    if (
      row.frame.byteLength === 0 ||
      row.digest !== digest(row.frame) ||
      (row.state === 'received' &&
        (row.claim !== null || row.outcome !== null || row.outcome_digest !== null)) ||
      (row.state === 'started' &&
        (!row.claim || row.outcome !== null || row.outcome_digest !== null)) ||
      (row.state === 'completed' &&
        (!row.claim || row.outcome === null || row.outcome_digest !== digest(row.outcome)))
    )
      throw new Error('Invalid realtime journal evidence');
    return row;
  }

  private record(key: RealtimeRequestKey, row: z.infer<typeof rowSchema>): RealtimeJournalRecord {
    const request = {
      ...key,
      requester: row.requester,
      expiresAt: row.expires_at,
      frame: Uint8Array.from(row.frame),
      digest: row.digest,
    };
    return row.state === 'completed' && row.outcome !== null
      ? { ...request, state: 'completed', outcome: Uint8Array.from(row.outcome) }
      : row.state === 'received'
        ? { ...request, state: 'received' }
        : { ...request, state: 'uncertain', outcomeStatus: 'unknown' };
  }

  private matching(db: Database.Database, request: RealtimeJournalRequest) {
    const row = this.readRow(db, request);
    if (!row) throw new RealtimeJournalError('missing');
    if (
      row.requester !== request.requester ||
      row.expires_at !== request.expiresAt ||
      !sameBytes(row.frame, request.frame)
    )
      throw new RealtimeJournalError('identity_conflict');
    return row;
  }

  private response(db: Database.Database, request: RealtimeRequestKey, index: number) {
    const raw = db
      .prepare(`SELECT frame, digest FROM realtime_responses WHERE ${whereKey} AND position = ?`)
      .get(...keyValues(request), index);
    if (raw === undefined) return null;
    const row = responseRowSchema.parse(raw);
    if (row.frame.byteLength === 0 || row.digest !== digest(row.frame))
      throw new Error('Invalid realtime response evidence');
    return Uint8Array.from(row.frame);
  }

  receive(input: RealtimeJournalRequest): RealtimeJournalRecord {
    const request = copyRequest(input);
    return this.withDatabase((db, control) =>
      db
        .transaction(() => {
          if (
            control
              .prepare('SELECT 1 FROM retired_requests WHERE identity = ?')
              .get(digest(Buffer.from(JSON.stringify(keyValues(request)))))
          )
            throw new RealtimeJournalError('archived_request');
          db.prepare(`INSERT OR IGNORE INTO realtime_requests
          (genesis, workspace_id, target_machine_id, request_id, requester,
           expires_at, frame, digest, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'received')`).run(
            ...keyValues(request),
            request.requester,
            request.expiresAt,
            Buffer.from(request.frame),
            digest(request.frame)
          );
          return this.record(request, this.matching(db, request));
        })
        .immediate()
    );
  }

  read(input: RealtimeRequestKey): RealtimeJournalRecord | null {
    const key = keySchema.parse(input);
    return this.withDatabase((db) => {
      const row = this.readRow(db, key);
      return row ? this.record(key, row) : null;
    });
  }

  /** Reserve before the start commit. A crash or failed start may spend a slot,
   * but can never restore one. Exact retries reuse their receipt; reset preserves it. */
  reserveDerivation(
    input: RealtimeJournalRequest,
    origin: { sessionId: string; userTurnId: string }
  ): boolean {
    const request = copyRequest(input);
    const ref = z
      .object({ sessionId: z.string().min(1), userTurnId: z.string().min(1) })
      .parse(origin);
    return this.withControl((db) => {
      const scope = [request.genesis, request.workspaceId, ref.sessionId, ref.userTurnId];
      const identity = digest(Buffer.from(JSON.stringify(keyValues(request))));
      const where =
        'genesis = ? AND workspace_id = ? AND origin_session_id = ? AND origin_turn_id = ?';
      if (
        db
          .prepare(`SELECT 1 FROM derived_claims WHERE ${where} AND request_identity = ?`)
          .get(...scope, identity)
      )
        return true;
      const { count } = z
        .object({ count: z.number().int().nonnegative().safe() })
        .parse(
          db.prepare(`SELECT COUNT(*) AS count FROM derived_claims WHERE ${where}`).get(...scope)
        );
      if (count >= MAX_DERIVED_TURNS_PER_ORIGIN) return false;
      db.prepare('INSERT INTO derived_claims VALUES (?, ?, ?, ?, ?)').run(...scope, identity);
      return true;
    });
  }

  private toForkConflict(raw: unknown): ForkConflictRecord {
    const row = forkConflictRowSchema.parse(raw);
    return {
      workspaceId: row.workspace_id,
      genesis: row.genesis,
      conflictSignerDeviceId: row.conflict_signer_device_id,
      conflictPosition: row.conflict_position,
      localHead: row.local_head,
      claimedHead: row.claimed_head,
      ownerMembership: row.owner_membership === 1,
      status: row.status,
      evidence: Uint8Array.from(row.evidence),
      resolution: row.resolution ? Uint8Array.from(row.resolution) : null,
      recordedAt: row.recorded_at,
      resolvedAt: row.resolved_at,
    };
  }

  recordForkConflict(input: ForkConflictInput): ForkConflictRecord {
    const parsed = forkConflictInputSchema.parse(input);
    const key = [
      parsed.workspaceId,
      parsed.genesis,
      parsed.conflictSignerDeviceId,
      parsed.conflictPosition,
      parsed.localHead,
      parsed.claimedHead,
    ] as const;
    const where =
      'workspace_id = ? AND genesis = ? AND conflict_signer_device_id = ? AND conflict_position = ? AND local_head = ? AND claimed_head = ?';
    return this.withControl((db) => {
      const existing = db.prepare(`SELECT * FROM fork_conflicts WHERE ${where}`).get(...key);
      if (existing !== undefined) {
        const record = this.toForkConflict(existing);
        if (record.status === 'pending' && parsed.ownerMembership && !record.ownerMembership) {
          db.prepare(`UPDATE fork_conflicts SET owner_membership = 1 WHERE ${where}`).run(...key);
          return this.toForkConflict(
            db.prepare(`SELECT * FROM fork_conflicts WHERE ${where}`).get(...key)
          );
        }
        return record;
      }
      const recordedAt = timestamp.parse(this.now());
      db.prepare(
        `INSERT INTO fork_conflicts (
          workspace_id, genesis, conflict_signer_device_id, conflict_position,
          local_head, claimed_head, owner_membership, status, evidence,
          resolution, recorded_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, ?, NULL)`
      ).run(...key, parsed.ownerMembership ? 1 : 0, Buffer.from(parsed.evidence), recordedAt);
      return this.toForkConflict(
        db.prepare(`SELECT * FROM fork_conflicts WHERE ${where}`).get(...key)
      );
    });
  }

  hasPendingOwnerForkConflict(scope: {
    readonly workspaceId: string;
    readonly genesis: string;
  }): boolean {
    const parsed = z.object({ workspaceId: z.string().min(1), genesis: hex64 }).parse(scope);
    return this.withControl(
      (db) =>
        db
          .prepare(
            `SELECT 1 FROM fork_conflicts
             WHERE workspace_id = ? AND genesis = ? AND owner_membership = 1 AND status = 'pending'
             LIMIT 1`
          )
          .get(parsed.workspaceId, parsed.genesis) !== undefined
    );
  }

  listForkConflicts(
    scope: { readonly workspaceId: string; readonly genesis: string },
    filter?: { readonly status?: 'pending' | 'resolved'; readonly ownerOnly?: boolean }
  ): ForkConflictRecord[] {
    const parsed = z.object({ workspaceId: z.string().min(1), genesis: hex64 }).parse(scope);
    return this.withControl((db) => {
      const clauses = ['workspace_id = ?', 'genesis = ?'];
      const params: Array<string | number> = [parsed.workspaceId, parsed.genesis];
      if (filter?.status) {
        clauses.push('status = ?');
        params.push(filter.status);
      }
      if (filter?.ownerOnly) clauses.push('owner_membership = 1');
      const rows = db
        .prepare(
          `SELECT * FROM fork_conflicts WHERE ${clauses.join(' AND ')}
           ORDER BY conflict_position ASC, conflict_signer_device_id ASC, claimed_head ASC`
        )
        .all(...params);
      return rows.map((row) => this.toForkConflict(row));
    });
  }

  resolveForkConflict(input: ForkConflictKey & { readonly resolution: Uint8Array }): {
    readonly outcome: 'resolved' | 'already-resolved' | 'not-found';
    readonly pendingOwnerConflicts: number;
  } {
    const parsed = forkConflictResolveSchema.parse(input);
    const key = [
      parsed.workspaceId,
      parsed.genesis,
      parsed.conflictSignerDeviceId,
      parsed.conflictPosition,
      parsed.localHead,
      parsed.claimedHead,
    ] as const;
    const where =
      'workspace_id = ? AND genesis = ? AND conflict_signer_device_id = ? AND conflict_position = ? AND local_head = ? AND claimed_head = ?';
    return this.withControl((db) => {
      const countPending = () =>
        z.object({ count: z.number().int().nonnegative().safe() }).parse(
          db
            .prepare(
              `SELECT COUNT(*) AS count FROM fork_conflicts
                 WHERE workspace_id = ? AND genesis = ? AND owner_membership = 1 AND status = 'pending'`
            )
            .get(parsed.workspaceId, parsed.genesis)
        ).count;
      const existing = db
        .prepare(`SELECT * FROM fork_conflicts WHERE ${where} AND owner_membership = 1`)
        .get(...key);
      if (existing === undefined) {
        return { outcome: 'not-found' as const, pendingOwnerConflicts: countPending() };
      }
      const record = this.toForkConflict(existing);
      if (record.status === 'resolved') {
        return { outcome: 'already-resolved' as const, pendingOwnerConflicts: countPending() };
      }
      const resolvedAt = timestamp.parse(this.now());
      db.prepare(
        `UPDATE fork_conflicts SET status = 'resolved', resolution = ?, resolved_at = ?
         WHERE ${where} AND owner_membership = 1 AND status = 'pending'`
      ).run(Buffer.from(parsed.resolution), resolvedAt, ...key);
      return { outcome: 'resolved' as const, pendingOwnerConflicts: countPending() };
    });
  }

  findForkConflict(input: {
    readonly workspaceId: string;
    readonly genesis: string;
    readonly conflictSignerDeviceId: string;
    readonly conflictPosition: number;
    readonly claimedHead: string;
  }): ForkConflictRecord | null {
    const parsed = z
      .object({
        workspaceId: z.string().min(1),
        genesis: hex64,
        conflictSignerDeviceId: hex64,
        conflictPosition: z.number().int().nonnegative().safe(),
        claimedHead: hex64,
      })
      .parse(input);
    return this.withControl((db) => {
      const row = db
        .prepare(
          `SELECT * FROM fork_conflicts
           WHERE workspace_id = ? AND genesis = ? AND conflict_signer_device_id = ?
             AND conflict_position = ? AND claimed_head = ?
           ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END
           LIMIT 1`
        )
        .get(
          parsed.workspaceId,
          parsed.genesis,
          parsed.conflictSignerDeviceId,
          parsed.conflictPosition,
          parsed.claimedHead
        );
      return row === undefined ? null : this.toForkConflict(row);
    });
  }

  private toPendingLedgerClaim(raw: unknown): PendingLedgerClaimRecord {
    const row = pendingLedgerClaimRowSchema.parse(raw);
    return {
      workspaceId: row.workspace_id,
      genesis: row.genesis,
      signerDeviceId: row.signer_device_id,
      ledgerPosition: row.ledger_position,
      claimedHead: row.claimed_head,
      reason: row.reason,
      localProjectId: row.local_project_id || undefined,
      verifiedLocalHead: row.verified_local_head ?? undefined,
      evidence: Uint8Array.from(row.evidence),
      recordedAt: row.recorded_at,
    };
  }

  findPendingLedgerClaim(input: PendingLedgerClaimKey): PendingLedgerClaimRecord | null {
    const parsed = pendingLedgerClaimKeySchema.parse(input);
    return this.withControl((db) => {
      const raw = db
        .prepare(
          `SELECT * FROM pending_ledger_claims
           WHERE workspace_id = ? AND genesis = ? AND signer_device_id = ?
             AND ledger_position = ? AND claimed_head = ? AND local_project_id = ?`
        )
        .get(
          parsed.workspaceId,
          parsed.genesis,
          parsed.signerDeviceId,
          parsed.ledgerPosition,
          parsed.claimedHead,
          parsed.localProjectId ?? ''
        );
      return raw ? this.toPendingLedgerClaim(raw) : null;
    });
  }

  findVerifiedPendingLocalHead(
    input: Omit<PendingLedgerClaimKey, 'localProjectId'>
  ): string | null {
    const parsed = pendingLedgerClaimKeySchema.omit({ localProjectId: true }).parse(input);
    return this.withControl((db) => {
      const raw = db
        .prepare(
          `SELECT verified_local_head FROM pending_ledger_claims
           WHERE workspace_id = ? AND genesis = ? AND signer_device_id = ?
             AND ledger_position = ? AND claimed_head = ? AND verified_local_head IS NOT NULL
           LIMIT 1`
        )
        .get(
          parsed.workspaceId,
          parsed.genesis,
          parsed.signerDeviceId,
          parsed.ledgerPosition,
          parsed.claimedHead
        ) as { verified_local_head?: string | null } | undefined;
      return raw?.verified_local_head ?? null;
    });
  }

  recordPendingLedgerClaim(input: PendingLedgerClaimInput): PendingLedgerClaimRecord {
    const parsed = pendingLedgerClaimInputSchema.parse(input);
    const key = [
      parsed.workspaceId,
      parsed.genesis,
      parsed.signerDeviceId,
      parsed.ledgerPosition,
      parsed.claimedHead,
      parsed.localProjectId ?? '',
    ] as const;
    const where =
      'workspace_id = ? AND genesis = ? AND signer_device_id = ? AND ledger_position = ? AND claimed_head = ? AND local_project_id = ?';
    return this.withControl((db) => {
      const recordedAt = timestamp.parse(this.now());
      db.prepare(
        `INSERT INTO pending_ledger_claims (
          workspace_id, genesis, signer_device_id, ledger_position, claimed_head,
          local_project_id, reason, verified_local_head, evidence, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_id, genesis, signer_device_id, ledger_position, claimed_head, local_project_id)
        DO UPDATE SET reason = excluded.reason,
          verified_local_head = COALESCE(excluded.verified_local_head, pending_ledger_claims.verified_local_head)`
      ).run(
        ...key,
        parsed.reason,
        parsed.verifiedLocalHead ?? null,
        Buffer.from(parsed.evidence),
        recordedAt
      );
      return this.toPendingLedgerClaim(
        db.prepare(`SELECT * FROM pending_ledger_claims WHERE ${where}`).get(...key)
      );
    });
  }

  listPendingLedgerClaims(scope: {
    readonly workspaceId: string;
    readonly genesis: string;
  }): PendingLedgerClaimRecord[] {
    const parsed = z.object({ workspaceId: z.string().min(1), genesis: hex64 }).parse(scope);
    return this.withControl((db) =>
      db
        .prepare(
          `SELECT * FROM pending_ledger_claims
           WHERE workspace_id = ? AND genesis = ?
           ORDER BY ledger_position ASC, signer_device_id ASC, claimed_head ASC, local_project_id ASC`
        )
        .all(parsed.workspaceId, parsed.genesis)
        .map((row) => this.toPendingLedgerClaim(row))
    );
  }

  deletePendingLedgerClaim(input: PendingLedgerClaimKey): void {
    const parsed = pendingLedgerClaimKeySchema.parse(input);
    this.withControl((db) => {
      db.prepare(
        `DELETE FROM pending_ledger_claims
         WHERE workspace_id = ? AND genesis = ? AND signer_device_id = ?
           AND ledger_position = ? AND claimed_head = ? AND local_project_id = ?`
      ).run(
        parsed.workspaceId,
        parsed.genesis,
        parsed.signerDeviceId,
        parsed.ledgerPosition,
        parsed.claimedHead,
        parsed.localProjectId ?? ''
      );
    });
  }

  readBackfillProgress(scope: {
    readonly workspaceId: string;
    readonly genesis: string;
    readonly targetPosition: number;
  }): {
    readonly nextIndex: number;
    readonly cursor: string | null;
    readonly verifiedHashes: Record<string, string>;
  } | null {
    const parsed = z
      .object({
        workspaceId: z.string().min(1),
        genesis: hex64,
        targetPosition: z.number().int().nonnegative().safe(),
      })
      .parse(scope);
    return this.withControl((db) => {
      const raw = db
        .prepare(
          `SELECT next_index, cursor, verified_hashes_json FROM fork_backfill_progress
           WHERE workspace_id = ? AND genesis = ? AND target_position = ?`
        )
        .get(parsed.workspaceId, parsed.genesis, parsed.targetPosition);
      if (raw === undefined) return null;
      const row = z
        .object({
          next_index: z.number().int().nonnegative().safe(),
          cursor: z.string().nullable(),
          verified_hashes_json: z.string(),
        })
        .parse(raw);
      return {
        nextIndex: row.next_index,
        cursor: row.cursor,
        verifiedHashes: z
          .record(z.string(), z.string())
          .parse(JSON.parse(row.verified_hashes_json)),
      };
    });
  }

  saveBackfillProgress(input: {
    readonly workspaceId: string;
    readonly genesis: string;
    readonly targetPosition: number;
    readonly nextIndex: number;
    readonly cursor: string | null;
    readonly verifiedHashes: Record<string, string>;
  }): void {
    const parsed = z
      .object({
        workspaceId: z.string().min(1),
        genesis: hex64,
        targetPosition: z.number().int().nonnegative().safe(),
        nextIndex: z.number().int().nonnegative().safe(),
        cursor: z.string().nullable(),
        verifiedHashes: z.record(z.string(), z.string()),
      })
      .parse(input);
    this.withControl((db) => {
      db.prepare(
        `INSERT INTO fork_backfill_progress (
          workspace_id, genesis, target_position, next_index, cursor, verified_hashes_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_id, genesis, target_position)
        DO UPDATE SET next_index = excluded.next_index,
          cursor = excluded.cursor,
          verified_hashes_json = excluded.verified_hashes_json,
          updated_at = excluded.updated_at`
      ).run(
        parsed.workspaceId,
        parsed.genesis,
        parsed.targetPosition,
        parsed.nextIndex,
        parsed.cursor,
        JSON.stringify(parsed.verifiedHashes),
        timestamp.parse(this.now())
      );
    });
  }

  clearBackfillProgress(scope: {
    readonly workspaceId: string;
    readonly genesis: string;
    readonly targetPosition: number;
  }): void {
    const parsed = z
      .object({
        workspaceId: z.string().min(1),
        genesis: hex64,
        targetPosition: z.number().int().nonnegative().safe(),
      })
      .parse(scope);
    this.withControl((db) => {
      db.prepare(
        `DELETE FROM fork_backfill_progress
         WHERE workspace_id = ? AND genesis = ? AND target_position = ?`
      ).run(parsed.workspaceId, parsed.genesis, parsed.targetPosition);
    });
  }

  /** Caller must recheck verified permissions immediately before this local claim. */
  claim(
    input: RealtimeJournalRequest
  ):
    | { state: 'claimed'; permit: RealtimeStartPermit }
    | { state: 'expired'; record: RealtimeJournalRecord }
    | { state: 'existing'; record: RealtimeJournalRecord } {
    const request = copyRequest(input);
    const claimed = this.withDatabase((db) =>
      db
        .transaction(() => {
          const row = this.matching(db, request);
          if (row.state !== 'received')
            return { state: 'existing' as const, record: this.record(request, row) };
          // 0 is an execution input's "no deadline" (owner decision 2026-11-10): it never
          // expires and no clock, skew check or floor applies to it. Its request ID still
          // starts only once. Feature requests keep their real deadline and this clock.
          if (request.expiresAt !== 0) {
            const current = timestamp.parse(this.now());
            // Caller supplies a current independently authenticated reference,
            // never a timestamp taken from this opaque request. No network here.
            const reference = this.options.trustedNow?.();
            if (reference !== undefined && current - timestamp.parse(reference) > 600_000)
              throw new RealtimeJournalError('clock_skew');
            const observed = db
              .prepare(
                'SELECT observed_at FROM realtime_clock WHERE genesis = ? AND workspace_id = ?'
              )
              .get(request.genesis, request.workspaceId);
            const previous = observed
              ? z.object({ observed_at: timestamp }).parse(observed).observed_at
              : 0;
            if (reference !== undefined && previous - reference > 600_000)
              throw new RealtimeJournalError('clock_skew');
            // Unauthenticated local peaks must not survive a clock correction.
            // Durable request IDs, rather than wall time, prevent repeat execution.
            const now = reference === undefined ? current : Math.max(reference, previous);
            db.prepare(`INSERT INTO realtime_clock (genesis, workspace_id, observed_at) VALUES (?, ?, ?)
              ON CONFLICT(genesis, workspace_id) DO UPDATE SET observed_at = excluded.observed_at`).run(
              request.genesis,
              request.workspaceId,
              now
            );
            if (request.expiresAt <= now)
              return { state: 'expired' as const, record: this.record(request, row) };
          }
          const claim = randomUUID();
          const changed = db
            .prepare(`UPDATE realtime_requests SET state = 'started', claim = ?
            WHERE ${whereKey} AND state = 'received'`)
            .run(claim, ...keyValues(request));
          if (changed.changes !== 1 || this.matching(db, request).claim !== claim)
            throw new Error('Realtime journal start claim was not retained');
          return { state: 'claimed' as const, claim };
        })
        .immediate()
    );
    if (claimed.state !== 'claimed') return claimed;
    const permit: RealtimeStartPermit = Object.freeze({ [permitBrand]: true });
    this.permits.set(permit, {
      request: { ...request, frame: Uint8Array.from(request.frame) },
      claim: claimed.claim,
    });
    return { state: 'claimed', permit };
  }

  /** Repeating an identical finish is safe; no other result may replace the first. */
  finish(permit: RealtimeStartPermit, outcome: Uint8Array): RealtimeJournalRecord {
    const owned = this.permits.get(permit);
    if (!owned) throw new RealtimeJournalError('permit');
    const bytes = Uint8Array.from(z.instanceof(Uint8Array).parse(outcome));
    if (owned.outcome && !sameBytes(owned.outcome, bytes))
      throw new RealtimeJournalError('outcome_conflict');
    owned.outcome ??= Uint8Array.from(bytes);
    return this.withDatabase((db) =>
      db
        .transaction(() => {
          const row = this.matching(db, owned.request);
          if (row.claim !== owned.claim) throw new RealtimeJournalError('permit');
          if (row.state === 'completed') {
            if (row.outcome === null || !sameBytes(row.outcome, bytes))
              throw new RealtimeJournalError('outcome_conflict');
            return this.record(owned.request, row);
          }
          if (row.state !== 'started') throw new RealtimeJournalError('permit');
          const changed = db
            .prepare(`UPDATE realtime_requests SET state = 'completed', outcome = ?, outcome_digest = ?
            WHERE ${whereKey} AND state = 'started' AND claim = ?`)
            .run(Buffer.from(bytes), digest(bytes), ...keyValues(owned.request), owned.claim);
          const completed = this.matching(db, owned.request);
          if (
            changed.changes !== 1 ||
            completed.state !== 'completed' ||
            completed.outcome === null ||
            !sameBytes(completed.outcome, bytes)
          )
            throw new Error('Realtime journal result was not retained');
          return this.record(owned.request, completed);
        })
        .immediate()
    );
  }

  /** I/O recovery retries the retained first result, never the business action. */
  retryFinish(permit: RealtimeStartPermit): RealtimeJournalRecord {
    const owned = this.permits.get(permit);
    if (!owned?.outcome) throw new RealtimeJournalError('permit');
    return this.finish(permit, owned.outcome);
  }

  /** Persist the already signed/encrypted original before either channel publishes it.
   * Slots are contiguous local positions starting at zero, not approved wire indices.
   * Started/completed owners may retain responses; this never changes the outcome. */
  retainResponse(
    permit: RealtimeStartPermit,
    input: { readonly index: number; readonly frame: Uint8Array }
  ): Uint8Array {
    const owned = this.permits.get(permit);
    if (!owned) throw new RealtimeJournalError('permit');
    const parsed = responseSchema.parse(input);
    const index = parsed.index;
    const frame = Uint8Array.from(parsed.frame);
    if (
      owned.pendingResponse &&
      (owned.pendingResponse.index !== index || !sameBytes(owned.pendingResponse.frame, frame))
    )
      throw new RealtimeJournalError('response_conflict');
    const saved = this.withDatabase((db) =>
      db
        .transaction(() => {
          const request = this.matching(db, owned.request);
          if (request.claim !== owned.claim || request.state === 'received')
            throw new RealtimeJournalError('permit');
          const existing = this.response(db, owned.request, index);
          if (existing) {
            if (!sameBytes(existing, frame)) throw new RealtimeJournalError('response_conflict');
            return existing;
          }
          const positions = z
            .object({
              count: z.number().int().nonnegative().safe(),
              last: z.number().int().min(-1).safe(),
            })
            .parse(
              db
                .prepare(`SELECT COUNT(*) AS count, COALESCE(MAX(position), -1) AS last
          FROM realtime_responses WHERE ${whereKey}`)
                .get(...keyValues(owned.request))
            );
          if (positions.last !== positions.count - 1)
            throw new Error('Invalid realtime response positions');
          if (index !== positions.count) throw new RealtimeJournalError('response_gap');
          // Rejections above never poison the owner. Once writing begins, retain one
          // exact original through uncertainty, even if the transaction rolls back.
          owned.pendingResponse ??= { index, frame };
          db.prepare(`INSERT INTO realtime_responses
          (genesis, workspace_id, target_machine_id, request_id, position, frame, digest)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
            ...keyValues(owned.request),
            index,
            Buffer.from(frame),
            digest(frame)
          );
          const retained = this.response(db, owned.request, index);
          if (retained === null || !sameBytes(retained, frame))
            throw new Error('Realtime response was not retained');
          const hasPending = db
            .prepare(
              "SELECT 1 FROM sqlite_master WHERE type='table' AND name='realtime_pending_acks'"
            )
            .get();
          if (hasPending && index === 0) {
            db.prepare(`DELETE FROM realtime_pending_acks WHERE ${whereKey}`).run(
              ...keyValues(owned.request)
            );
          }
          if (index === 0) {
            const memKey = JSON.stringify(keyValues(owned.request));
            this.memoryPendingAcks.delete(memKey);
            this.memoryPendingResponses.delete(memKey);
            this.reservedPendingSlots.delete(memKey);
          }
          return retained;
        })
        .immediate()
    );
    owned.pendingResponse = undefined;
    return saved;
  }

  /** Retry only the pending original response; never execute, sign or encrypt again. */
  retryResponse(permit: RealtimeStartPermit): Uint8Array {
    const owned = this.permits.get(permit);
    if (!owned?.pendingResponse) throw new RealtimeJournalError('permit');
    return this.retainResponse(permit, owned.pendingResponse);
  }

  private occupiedPendingSlotCount(): number {
    const keys = new Set<string>(this.reservedPendingSlots.keys());
    for (const key of this.memoryPendingAcks.keys()) keys.add(key);
    for (const key of this.memoryPendingResponses.keys()) keys.add(key);
    return keys.size;
  }

  hasPendingAckCapacity(): boolean {
    return this.occupiedPendingSlotCount() < 32;
  }

  reservePendingSlot(input: RealtimeJournalRequest): symbol | null {
    const memKey = JSON.stringify(keyValues(copyRequest(input)));
    if (this.reservedPendingSlots.has(memKey)) return null;
    if (
      !this.memoryPendingAcks.has(memKey) &&
      !this.memoryPendingResponses.has(memKey) &&
      this.occupiedPendingSlotCount() >= 32
    ) {
      return null;
    }
    const token = Symbol(memKey);
    this.reservedPendingSlots.set(memKey, token);
    return token;
  }

  releasePendingSlot(input: RealtimeJournalRequest, token?: symbol): void {
    const memKey = JSON.stringify(keyValues(copyRequest(input)));
    if (token === undefined || this.reservedPendingSlots.get(memKey) === token) {
      this.reservedPendingSlots.delete(memKey);
    }
  }

  retainMemoryPendingResponse(permit: RealtimeStartPermit, frame: Uint8Array): void {
    const owned = this.permits.get(permit);
    if (!owned) throw new RealtimeJournalError('permit');
    const memKey = JSON.stringify(keyValues(owned.request));
    if (
      this.occupiedPendingSlotCount() < 32 ||
      this.reservedPendingSlots.has(memKey) ||
      this.memoryPendingAcks.has(memKey) ||
      this.memoryPendingResponses.has(memKey)
    ) {
      this.memoryPendingResponses.set(memKey, { permit, frame: Uint8Array.from(frame) });
    }
  }

  readPendingResponse(
    input: RealtimeJournalRequest
  ): { permit: RealtimeStartPermit; frame: Uint8Array } | null {
    const memKey = JSON.stringify(keyValues(copyRequest(input)));
    return this.memoryPendingResponses.get(memKey) ?? null;
  }

  deletePendingResponse(input: RealtimeJournalRequest): void {
    const memKey = JSON.stringify(keyValues(copyRequest(input)));
    this.memoryPendingResponses.delete(memKey);
  }

  retainPendingAck(permit: RealtimeStartPermit, ackJson: string): void {
    const owned = this.permits.get(permit);
    if (!owned) throw new RealtimeJournalError('permit');
    const memKey = JSON.stringify(keyValues(owned.request));
    if (
      this.occupiedPendingSlotCount() < 32 ||
      this.reservedPendingSlots.has(memKey) ||
      this.memoryPendingAcks.has(memKey)
    ) {
      this.memoryPendingAcks.set(memKey, { permit, ackJson });
    }
    this.withDatabase((db) =>
      db
        .transaction(() => {
          const request = this.matching(db, owned.request);
          if (request.claim !== owned.claim || request.state === 'received')
            throw new RealtimeJournalError('permit');
          db.exec(
            'CREATE TABLE IF NOT EXISTS realtime_pending_acks (genesis TEXT NOT NULL, workspace_id TEXT NOT NULL, target_machine_id TEXT NOT NULL, request_id TEXT NOT NULL, ack_json TEXT NOT NULL, PRIMARY KEY (genesis, workspace_id, target_machine_id, request_id)) WITHOUT ROWID'
          );
          db.prepare(
            `INSERT OR REPLACE INTO realtime_pending_acks (genesis, workspace_id, target_machine_id, request_id, ack_json) VALUES (?, ?, ?, ?, ?)`
          ).run(...keyValues(owned.request), ackJson);
        })
        .immediate()
    );
    this.memoryPendingAcks.delete(memKey);
    this.reservedPendingSlots.delete(memKey);
  }

  readPendingAck(input: RealtimeJournalRequest): string | null {
    const request = copyRequest(input);
    const memKey = JSON.stringify(keyValues(request));
    const inMemory = this.memoryPendingAcks.get(memKey);
    if (inMemory) {
      try {
        this.retainPendingAck(inMemory.permit, inMemory.ackJson);
      } catch {
        undefined;
      }
      return inMemory.ackJson;
    }
    return this.withDatabase((db) => {
      this.matching(db, request);
      const hasTable = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='realtime_pending_acks'")
        .get();
      if (!hasTable) return null;
      const row = db
        .prepare(`SELECT ack_json FROM realtime_pending_acks WHERE ${whereKey}`)
        .get(...keyValues(request)) as { ack_json?: unknown } | undefined;
      return typeof row?.ack_json === 'string' ? row.ack_json : null;
    });
  }

  retainResponseForPendingAck(input: RealtimeJournalRequest, frameBytes: Uint8Array): Uint8Array {
    const request = copyRequest(input);
    const memKey = JSON.stringify(keyValues(request));
    const frame = Uint8Array.from(z.instanceof(Uint8Array).parse(frameBytes));
    const saved = this.withDatabase((db) =>
      db
        .transaction(() => {
          const row = this.matching(db, request);
          if (row.state === 'received') throw new RealtimeJournalError('permit');
          const existing = this.response(db, request, 0);
          const hasTable = db
            .prepare(
              "SELECT 1 FROM sqlite_master WHERE type='table' AND name='realtime_pending_acks'"
            )
            .get();
          if (existing) {
            if (!sameBytes(existing, frame)) throw new RealtimeJournalError('response_conflict');
            if (hasTable) {
              db.prepare(`DELETE FROM realtime_pending_acks WHERE ${whereKey}`).run(
                ...keyValues(request)
              );
            }
            return existing;
          }
          const pending = hasTable
            ? db
                .prepare(`SELECT ack_json FROM realtime_pending_acks WHERE ${whereKey}`)
                .get(...keyValues(request))
            : undefined;
          if (!pending && !this.memoryPendingAcks.has(memKey))
            throw new RealtimeJournalError('permit');
          db.prepare(`INSERT INTO realtime_responses
          (genesis, workspace_id, target_machine_id, request_id, position, frame, digest)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
            ...keyValues(request),
            0,
            Buffer.from(frame),
            digest(frame)
          );
          if (hasTable) {
            db.prepare(`DELETE FROM realtime_pending_acks WHERE ${whereKey}`).run(
              ...keyValues(request)
            );
          }
          const retained = this.response(db, request, 0);
          if (retained === null || !sameBytes(retained, frame))
            throw new Error('Realtime response was not retained');
          return retained;
        })
        .immediate()
    );
    this.memoryPendingAcks.delete(memKey);
    this.memoryPendingResponses.delete(memKey);
    this.reservedPendingSlots.delete(memKey);
    return saved;
  }

  /** Match the full original request before reading an owned response copy.
   * Reopening grants no start permit or authority to regenerate a missing frame. */
  readResponse(input: RealtimeJournalRequest, index: number): Uint8Array | null {
    const request = copyRequest(input);
    const position = responseSchema.shape.index.parse(index);
    return this.withDatabase((db) => {
      this.matching(db, request);
      return this.response(db, request, position);
    });
  }
}
