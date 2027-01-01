import { getLogger } from '@/utils/logger';
import {
  LODY_MAX_CHAIN_DEPTH,
  LodyOperationCompletionSchema,
  LodyOperationIdSchema,
  type LodyOperationCompletion,
  type StoredLodyOperation,
} from '@lody/shared';
import type Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { OrchestrationConnection } from '../platform/database';
import {
  batchDepth,
  type DepthLimitedIntent,
  type InboxBatch,
  type InboxInput,
  type InboxMember,
  type InboxRelease,
  type InboxScope,
  type InboxTurnBinding,
  type InboxStopBoundary,
  type InboxStopInputs,
  type InboxTurnDecision,
  type UnreadInboxSnapshot,
} from './model';
import {
  canFenceBatch,
  INTERRUPTED_TURN_CONTINUATION_ID_PREFIX,
  inputAcceptance,
  operationInboxCompletion,
  resumesInbox,
  restartSource,
  restartsReply,
} from './rules';

const StateRow = z.object({
  revision: z.number(),
  paused: z.number(),
  active_execution: z.string().nullable(),
  active_input: z.string().nullable(),
  last_chain_depth: z.number(),
});
const BatchRow = z.object({
  batch_id: z.string(),
  workspace_id: z.string(),
  session_id: z.string(),
  user_id: z.string(),
  input_id: z.string(),
  kind: z.enum(['human', 'task', 'automatic', 'automation']),
  config_json: z.string(),
  revision: z.number(),
  owner: z.string(),
  watermark: z.number(),
  member_count: z.number().positive(),
  chain_depth: z.number(),
  state: z.enum(['prepared', 'submitting', 'submitted', 'unknown', 'settled', 'superseded']),
});
const MemberRow = z.object({
  sequence: z.number(),
  operation_id: z.string(),
  operation_kind: z.enum([
    'session_create',
    'session_create_many',
    'session_chat',
    'session_chat_many',
  ]),
  source_turn_id: z.string().nullable(),
  frozen_config_json: z.string().nullable().optional(),
  created_at: z.string().nullable(),
  completed_at: z.string().nullable(),
  chain_depth: z.number(),
  completion_json: z.string(),
});

const hashDirectTurnSeed = (seed: string): string =>
  `direct-turn-${createHash('sha256').update(seed).digest('hex').slice(0, 32)}`;

/** Uses the Operation connection; completion is indexed in its existing transaction. */
const normalizeDirectTurnOperationId = (raw: string): string => {
  if (!raw.startsWith('direct-turn:')) return raw;
  const rest = raw.slice('direct-turn:'.length);
  const sep = rest.indexOf(':');
  return sep > 0
    ? buildDirectChildCompletionOperationId(rest.slice(0, sep), rest.slice(sep + 1))
    : hashDirectTurnSeed(raw);
};

export const buildDirectChildCompletionOperationId = (
  targetSessionId: string,
  settledTurnId: string
): string => hashDirectTurnSeed(`${targetSessionId}\0${settledTurnId}`);

export class InboxSqlite {
  private operationsTablePresent = false;

  constructor(
    private readonly db: Database.Database,
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly connection?: OrchestrationConnection
  ) {}

  static migrate(db: Database.Database): void {
    const schema = db.prepare('SELECT sql FROM sqlite_master WHERE name=?');
    const currentProtocol = () =>
      (schema.get('inbox_modes') as { sql: string } | undefined)?.sql.includes('protocol=2');
    const column = db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?');
    // Check the same columns on open and again under the migration lock.
    const additions = [
      ['inbox_sessions', 'active_input', 'TEXT'],
      ['inbox_sessions', 'last_chain_depth', 'INTEGER NOT NULL DEFAULT 0'],
      ['inbox_resources', 'generation', 'INTEGER NOT NULL DEFAULT 0'],
      ['inbox_inputs', 'cancellation_reason', 'TEXT'],
      ['inbox_results', 'consumed_at', 'TEXT'],
      ['inbox_turn_history', 'continued_by', 'TEXT'],
      ['inbox_turn_history', 'resume_after', 'TEXT'],
    ] as const;
    if (
      currentProtocol() &&
      [
        'inbox_stops',
        'inbox_turn_control',
        'inbox_release_handoff',
        'inbox_recoveries',
        'inbox_read_turns',
      ].every((name) => schema.get(name)) &&
      additions.every(([table, name]) => column.get(table, name))
    )
      return;
    db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS inbox_recoveries(
          workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, snapshot_token TEXT NOT NULL,
          execution_id TEXT, recovered_at TEXT NOT NULL,
          PRIMARY KEY(workspace_id,session_id,snapshot_token));
        CREATE TABLE IF NOT EXISTS inbox_stops(
          workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, cancel_id TEXT NOT NULL,
          execution_id TEXT NOT NULL, user_id TEXT NOT NULL, revision INTEGER NOT NULL,
          PRIMARY KEY(workspace_id,session_id,cancel_id));
        CREATE TABLE IF NOT EXISTS inbox_turn_control(
          workspace_id TEXT NOT NULL, session_id TEXT NOT NULL,
          cancel_id TEXT, generation TEXT, cursor TEXT,
          released_execution TEXT, released_user TEXT, released_assistant TEXT,
          PRIMARY KEY(workspace_id,session_id));
        CREATE TABLE IF NOT EXISTS inbox_turn_history(
          workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, execution_id TEXT NOT NULL,
          input_id TEXT NOT NULL, assistant_id TEXT NOT NULL, generation TEXT NOT NULL,
          submitted INTEGER NOT NULL DEFAULT 0,
          status TEXT CHECK(status IN ('handled','failed','canceled','delivery_unknown')), ended_at INTEGER,
          continued_by TEXT, resume_after TEXT,
          CHECK((status IS NULL) = (ended_at IS NULL)),
          PRIMARY KEY(workspace_id,session_id,execution_id,input_id));
        CREATE TABLE IF NOT EXISTS inbox_resources(
          workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, user_id TEXT NOT NULL,
          execution_id TEXT NOT NULL, identity_json TEXT, state TEXT NOT NULL DEFAULT 'active', cause TEXT, generation INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(workspace_id,session_id,execution_id));
        CREATE TABLE IF NOT EXISTS inbox_modes(workspace_id TEXT PRIMARY KEY, owner TEXT NOT NULL, protocol INTEGER NOT NULL CHECK(protocol=2));
        CREATE TABLE IF NOT EXISTS inbox_sessions(
          workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, user_id TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0,
          blocked INTEGER NOT NULL DEFAULT 0, active_execution TEXT, active_input TEXT,
          last_chain_depth INTEGER NOT NULL DEFAULT 0, config_json TEXT,
          PRIMARY KEY(workspace_id,session_id,user_id));
        CREATE TABLE IF NOT EXISTS inbox_results(
          sequence INTEGER PRIMARY KEY, workspace_id TEXT NOT NULL, session_id TEXT NOT NULL,
          user_id TEXT NOT NULL, operation_id TEXT NOT NULL, operation_kind TEXT NOT NULL, source_turn_id TEXT, created_at TEXT, completed_at TEXT,
          chain_depth INTEGER NOT NULL, completion_json TEXT NOT NULL,
          automatic_eligible INTEGER NOT NULL DEFAULT 1, claim TEXT, consumed INTEGER NOT NULL DEFAULT 0, consumed_at TEXT,
          UNIQUE(session_id,operation_id));
        CREATE TABLE IF NOT EXISTS inbox_inputs(
          workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, user_id TEXT NOT NULL,
          input_id TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL,
          canceled INTEGER NOT NULL DEFAULT 0, finished INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(workspace_id,session_id,input_id));
        CREATE TABLE IF NOT EXISTS inbox_releases(
          workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, user_id TEXT NOT NULL,
          execution_id TEXT NOT NULL, outcome TEXT NOT NULL, watermark INTEGER NOT NULL,
          PRIMARY KEY(workspace_id,session_id,execution_id));
        -- Rust and older owners only insert shared receipts. Invalidate the
        -- Node override in that same transaction, retaining the Stop boundary.
        -- A matching diagnostic must preserve the actual (possibly steered) reply.
        CREATE TRIGGER IF NOT EXISTS inbox_release_handoff AFTER INSERT ON inbox_releases
        BEGIN
          UPDATE inbox_turn_control SET released_execution=NULL,released_user=NULL,released_assistant=NULL
          WHERE workspace_id=NEW.workspace_id AND session_id=NEW.session_id
            AND released_execution<>NEW.execution_id;
        END;
        -- A pre-trigger override is stale only if both receipts prove their order.
        UPDATE inbox_turn_control AS c SET released_execution=NULL,released_user=NULL,released_assistant=NULL
        WHERE EXISTS (
          SELECT 1 FROM inbox_releases r JOIN inbox_releases newer
            ON newer.workspace_id=r.workspace_id AND newer.session_id=r.session_id AND newer.rowid>r.rowid
          WHERE r.workspace_id=c.workspace_id AND r.session_id=c.session_id AND r.execution_id=c.released_execution
        );
        CREATE TABLE IF NOT EXISTS inbox_intents(
          intent_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, session_id TEXT NOT NULL,
          user_id TEXT NOT NULL, execution_id TEXT NOT NULL, watermark INTEGER NOT NULL,
          input_json TEXT NOT NULL, batch_id TEXT, state TEXT NOT NULL DEFAULT 'pending',
          UNIQUE(workspace_id,session_id,execution_id));
        CREATE TABLE IF NOT EXISTS inbox_batches(
          batch_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, session_id TEXT NOT NULL,
          user_id TEXT NOT NULL, input_id TEXT NOT NULL, kind TEXT NOT NULL,
          config_json TEXT NOT NULL, revision INTEGER NOT NULL, owner TEXT NOT NULL,
          watermark INTEGER NOT NULL, member_count INTEGER NOT NULL CHECK(member_count>0),
          chain_depth INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'prepared', cause TEXT);
        CREATE UNIQUE INDEX IF NOT EXISTS inbox_live_input ON inbox_batches(workspace_id,session_id,input_id)
          WHERE state IN ('prepared','submitting','submitted','unknown');
        CREATE TABLE IF NOT EXISTS inbox_members(
          batch_id TEXT NOT NULL REFERENCES inbox_batches(batch_id), sequence INTEGER NOT NULL REFERENCES inbox_results(sequence),
          PRIMARY KEY(batch_id,sequence));
        CREATE TABLE IF NOT EXISTS inbox_read_turns(
          workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, user_id TEXT NOT NULL,
          target_session_id TEXT NOT NULL, assistant_turn_id TEXT NOT NULL,
          PRIMARY KEY(workspace_id,session_id,user_id,target_session_id,assistant_turn_id));
      `);
      for (const [table, name, type] of additions) {
        if (column.get(table, name)) continue;
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
        if (name === 'consumed_at')
          db.exec('UPDATE inbox_results SET consumed_at=completed_at WHERE consumed=1');
      }
      if (!currentProtocol()) {
        db.exec(`ALTER TABLE inbox_modes RENAME TO inbox_modes_v1;
          CREATE TABLE inbox_modes(workspace_id TEXT PRIMARY KEY,owner TEXT NOT NULL,protocol INTEGER NOT NULL CHECK(protocol=2));
          INSERT INTO inbox_modes SELECT workspace_id,owner,2 FROM inbox_modes_v1;
          DROP TABLE inbox_modes_v1;`);
      }
    }).immediate();
  }

  private insertInboxCompletion(args: {
    scope: InboxScope;
    operationId: string;
    operationKind: StoredLodyOperation['kind'];
    sourceTurnId?: string;
    createdAt: string;
    completedAt: string;
    chainDepth: number;
    completion: LodyOperationCompletion;
    inputConfig?: InboxInput['config'];
    recordNonWakeable: boolean;
  }): boolean {
    if (
      this.db
        .prepare('SELECT 1 FROM inbox_results WHERE session_id=? AND operation_id=?')
        .get(args.scope.sessionId, args.operationId)
    )
      return false;
    const receipt = operationInboxCompletion(args.completion);
    if (!receipt && !args.recordNonWakeable) return false;
    const { value } = this.db
      .prepare(
        "UPDATE orchestration_meta SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT) WHERE key='inbox_sequence' RETURNING CAST(value AS INTEGER) AS value"
      )
      .get() as { value: number };
    this.db
      .prepare(`INSERT INTO inbox_results(sequence,workspace_id,session_id,user_id,operation_id,operation_kind,source_turn_id,created_at,completed_at,chain_depth,completion_json,automatic_eligible,consumed,consumed_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,1,?,?)`)
      .run(
        value,
        args.scope.workspaceId,
        args.scope.sessionId,
        args.scope.userId,
        args.operationId,
        args.operationKind,
        args.sourceTurnId ?? null,
        args.createdAt,
        args.completedAt,
        args.chainDepth,
        JSON.stringify(receipt ?? args.completion),
        receipt ? 0 : 1,
        receipt ? null : this.now()
      );
    if (receipt) {
      this.requestAutomatic(args.scope, args.inputConfig ?? {}, `completion:${value}`);
    }
    return true;
  }
  /** Persist the receipt and idle wake intent in the same Operation completion transaction. */
  indexCompletion(operation: StoredLodyOperation): void {
    if (!operation.completion || !operation.finishedAt) throw new Error('Missing completion');
    this.insertInboxCompletion({
      scope: {
        workspaceId: operation.workspaceId,
        sessionId: operation.requesterSessionId,
        userId: operation.requesterUserId,
      },
      operationId: operation.operationId,
      operationKind: operation.kind,
      sourceTurnId: operation.frozenContinuationConfig.sourceTurnId,
      createdAt: operation.createdAt,
      completedAt: operation.finishedAt,
      chainDepth: operation.initiatorChainDepth,
      completion: operation.completion,
      inputConfig: operation.frozenContinuationConfig.inputConfig,
      recordNonWakeable: true,
    });
  }
  /** Persist a direct child turn completion receipt for a coordinator conversation. */
  indexDirectCompletion(args: {
    workspaceId: string;
    sessionId: string;
    userId: string;
    operationId: string;
    sourceTurnId?: string;
    createdAt: string;
    completedAt: string;
    completion: StoredLodyOperation['completion'];
    inputConfig?: InboxInput['config'];
  }): boolean {
    if (!args.completion) return false;
    return this.insertInboxCompletion({
      scope: { workspaceId: args.workspaceId, sessionId: args.sessionId, userId: args.userId },
      operationId: LodyOperationIdSchema.parse(args.operationId),
      operationKind: 'session_chat',
      sourceTurnId: args.sourceTurnId,
      createdAt: args.createdAt,
      completedAt: args.completedAt,
      chainDepth: 0,
      completion: args.completion,
      inputConfig: args.inputConfig,
      recordNonWakeable: false,
    });
  }
  private requestAutomatic(
    scope: InboxScope,
    config: InboxInput['config'],
    executionId: string
  ): void {
    this.ensure(scope);
    if (
      this.db
        .prepare(
          'SELECT 1 FROM inbox_sessions WHERE workspace_id=? AND session_id=? AND (paused=1 OR active_execution IS NOT NULL)'
        )
        .get(scope.workspaceId, scope.sessionId)
    )
      return;
    if (
      this.db
        .prepare(
          'SELECT 1 FROM inbox_inputs WHERE workspace_id=? AND session_id=? AND canceled=0 AND finished=0'
        )
        .get(scope.workspaceId, scope.sessionId)
    )
      return;
    if (
      this.db
        .prepare(
          "SELECT 1 FROM inbox_intents WHERE workspace_id=? AND session_id=? AND state IN ('pending','prepared')"
        )
        .get(scope.workspaceId, scope.sessionId)
    )
      return;
    const watermark = this.watermark(scope);
    if (!this.available(scope, watermark, true).length) return;
    const {
      _lodyAutomation: _origin,
      _lodyStandaloneCreate: _standalone,
      ...continuation
    } = config;
    const input: InboxInput = {
      ...scope,
      config: continuation,
      kind: 'automatic',
      inputId: `inbox:${executionId}`,
    };
    this.db
      .prepare(
        "INSERT INTO inbox_intents(intent_id,workspace_id,session_id,user_id,execution_id,watermark,input_json,state) VALUES(?,?,?,?,?,?,?,'pending')"
      )
      .run(
        randomUUID(),
        scope.workspaceId,
        scope.sessionId,
        scope.userId,
        executionId,
        watermark,
        JSON.stringify(input)
      );
  }
  hasRunnableWork(workspaceId: string, sessionId: string): boolean {
    return !!this.db
      .prepare(`SELECT 1 FROM inbox_sessions s WHERE s.workspace_id=? AND s.session_id=? AND
      (s.active_execution IS NOT NULL OR (s.paused=0 AND EXISTS(
        SELECT 1 FROM inbox_intents i WHERE i.workspace_id=s.workspace_id AND i.session_id=s.session_id AND i.user_id=s.user_id AND i.state IN ('pending','prepared')))) LIMIT 1`)
      .get(workspaceId, sessionId);
  }
  closeConnection(): void {
    if (this.db.open) this.db.close();
  }
  /** Called in the Operation retention transaction. Never expire live claims. */
  cleanupExpired(): void {
    const expired = this.db
      .prepare(`SELECT b.batch_id FROM inbox_batches b
      WHERE b.state IN ('settled','unknown','superseded') AND NOT EXISTS(
        SELECT 1 FROM inbox_members m JOIN inbox_results r USING(sequence)
        JOIN operations o ON o.requester_session_id=r.session_id AND o.operation_id=r.operation_id
        WHERE m.batch_id=b.batch_id)`)
      .all() as { batch_id: string }[];
    for (const { batch_id } of expired) {
      this.db.prepare('DELETE FROM inbox_members WHERE batch_id=?').run(batch_id);
      this.db.prepare('DELETE FROM inbox_intents WHERE batch_id=?').run(batch_id);
      this.db.prepare('DELETE FROM inbox_batches WHERE batch_id=?').run(batch_id);
    }
    this.db.exec(`DELETE FROM inbox_results WHERE consumed=1
      AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.requester_session_id=inbox_results.session_id AND o.operation_id=inbox_results.operation_id)
      AND NOT EXISTS(SELECT 1 FROM inbox_members m WHERE m.sequence=inbox_results.sequence);
      DELETE FROM inbox_read_turns WHERE NOT EXISTS(
        SELECT 1 FROM inbox_results r WHERE r.workspace_id=inbox_read_turns.workspace_id
          AND r.session_id=inbox_read_turns.session_id AND r.user_id=inbox_read_turns.user_id
          AND r.consumed=0 AND r.claim IS NULL);
      UPDATE inbox_intents SET input_json='{}' WHERE state NOT IN ('pending','prepared');`);
  }
  /** Permanent session deletion removes all copied user data, including passive results. */
  deleteSession(sessionId: string): void {
    this.db
      .prepare(
        'DELETE FROM inbox_members WHERE batch_id IN(SELECT batch_id FROM inbox_batches WHERE session_id=?)'
      )
      .run(sessionId);
    for (const table of [
      'inbox_batches',
      'inbox_results',
      'inbox_read_turns',
      'inbox_intents',
      'inbox_releases',
      'inbox_inputs',
      'inbox_resources',
      'inbox_stops',
      'inbox_turn_history',
      'inbox_turn_control',
      'inbox_recoveries',
      'inbox_sessions',
    ]) {
      this.db.prepare(`DELETE FROM ${table} WHERE session_id=?`).run(sessionId);
    }
  }
  private transaction<A>(f: () => A): A {
    return this.connection
      ? (this.connection.withImmediate(f as () => never) as A)
      : this.db.transaction(f).immediate();
  }
  private ensure(s: InboxScope): void {
    this.db
      .prepare(
        'INSERT OR IGNORE INTO inbox_sessions(workspace_id,session_id,user_id,paused,last_chain_depth) SELECT ?,?,?,COALESCE(MAX(paused),0),COALESCE(MAX(last_chain_depth),0) FROM inbox_sessions WHERE workspace_id=? AND session_id=?'
      )
      .run(s.workspaceId, s.sessionId, s.userId, s.workspaceId, s.sessionId);
  }
  private state(s: InboxScope) {
    this.ensure(s);
    return StateRow.parse(
      this.db
        .prepare(
          'SELECT revision,paused,active_execution,active_input,last_chain_depth FROM inbox_sessions WHERE workspace_id=? AND session_id=? AND user_id=?'
        )
        .get(s.workspaceId, s.sessionId, s.userId)
    );
  }
  private currentOwner(workspaceId: string, owner: string): boolean {
    return !!this.db
      .prepare('SELECT 1 FROM inbox_modes WHERE workspace_id=? AND owner=? AND protocol=2')
      .get(workspaceId, owner);
  }
  activate(workspaceId: string, owner: string): void {
    this.transaction(() => {
      const prior = this.db
        .prepare('SELECT protocol FROM inbox_modes WHERE workspace_id=?')
        .get(workspaceId) as { protocol: number } | undefined;
      if (prior && prior.protocol !== 2) throw new Error('INBOX_PROTOCOL_REQUIRED');
      // The host lease/process-exit barrier is required before changing the owner.
      this.db
        .prepare(
          'INSERT INTO inbox_modes VALUES(?,?,2) ON CONFLICT(workspace_id) DO UPDATE SET owner=excluded.owner'
        )
        .run(workspaceId, owner);
      const legacyDirectRows = this.db
        .prepare(
          "SELECT sequence, session_id, operation_id FROM inbox_results WHERE workspace_id=? AND operation_id LIKE 'direct-turn:%'"
        )
        .all(workspaceId) as Array<{ sequence: number; session_id: string; operation_id: string }>;
      for (const row of legacyDirectRows) {
        const normalized = normalizeDirectTurnOperationId(row.operation_id);
        const duplicate = this.db
          .prepare('SELECT 1 FROM inbox_results WHERE session_id=? AND operation_id=?')
          .get(row.session_id, normalized);
        if (duplicate) {
          this.db.prepare('DELETE FROM inbox_members WHERE sequence=?').run(row.sequence);
          this.db.prepare('DELETE FROM inbox_results WHERE sequence=?').run(row.sequence);
        } else {
          this.db
            .prepare('UPDATE inbox_results SET operation_id=? WHERE sequence=?')
            .run(normalized, row.sequence);
        }
      }
      const uncertain = this.db
        .prepare(
          "SELECT * FROM inbox_batches WHERE workspace_id=? AND owner<>? AND state IN ('submitting','submitted')"
        )
        .all(workspaceId, owner);
      for (const row of uncertain)
        this.settle(
          this.decodeBatch(row),
          'unknown',
          'Previous owner exited without a final receipt'
        );
      this.db
        .prepare("UPDATE inbox_batches SET owner=? WHERE workspace_id=? AND state='prepared'")
        .run(owner, workspaceId);
      const interrupted = this.db
        .prepare(
          'SELECT workspace_id,session_id,user_id,active_execution,active_input FROM inbox_sessions WHERE workspace_id=? AND (active_execution IS NOT NULL OR blocked=1)'
        )
        .all(workspaceId) as Array<{
        workspace_id: string;
        session_id: string;
        user_id: string;
        active_execution: string | null;
        active_input: string | null;
      }>;
      for (const row of interrupted) {
        if (row.active_input) {
          this.supersedeInput(workspaceId, row.session_id, row.active_input);
          this.db
            .prepare(
              'UPDATE inbox_inputs SET finished=1 WHERE workspace_id=? AND session_id=? AND input_id=?'
            )
            .run(workspaceId, row.session_id, row.active_input);
        }
        if (row.active_execution)
          this.rememberRelease(workspaceId, row.session_id, row.active_execution, row.user_id);
        this.writeDiagnostic(() => {
          if (row.active_execution)
            this.db
              .prepare('INSERT OR IGNORE INTO inbox_releases VALUES(?,?,?,?,?,?)')
              .run(
                workspaceId,
                row.session_id,
                row.user_id,
                row.active_execution,
                'failed',
                this.watermark({ workspaceId, sessionId: row.session_id, userId: row.user_id })
              );
        });
        getLogger('inbox').warn(
          `[${row.session_id}] Previous run was interrupted when Lody exited; result unknown, not retried`
        );
      }
      // `blocked` is no longer written; clearing it only repairs pre-#2067 stores.
      this.db
        .prepare(
          'UPDATE inbox_sessions SET blocked=0,active_execution=NULL,active_input=NULL,revision=revision+1 WHERE workspace_id=? AND (active_execution IS NOT NULL OR blocked=1)'
        )
        .run(workspaceId);
      // Clear any legacy stranded `active_input` left behind when `active_execution` was withdrawn.
      this.db
        .prepare(
          'UPDATE inbox_sessions SET active_input=NULL WHERE workspace_id=? AND active_execution IS NULL AND active_input IS NOT NULL'
        )
        .run(workspaceId);
      // Release any orphan `prepared` batch claims whose associated input is already terminal or missing.
      const orphanedPreparedInputs = this.db
        .prepare(
          `SELECT DISTINCT b.session_id, b.input_id
           FROM inbox_batches b
           WHERE b.workspace_id = ?
             AND b.state = 'prepared'
             AND b.kind <> 'automatic'
             AND NOT EXISTS (
               SELECT 1 FROM inbox_inputs i
               WHERE i.workspace_id = b.workspace_id
                 AND i.session_id = b.session_id
                 AND i.input_id = b.input_id
                 AND i.finished = 0
                 AND i.canceled = 0
             )`
        )
        .all(workspaceId) as Array<{ session_id: string; input_id: string }>;
      for (const orphan of orphanedPreparedInputs) {
        this.supersedeInput(workspaceId, orphan.session_id, orphan.input_id);
      }
    });
  }
  deactivate(workspaceId: string, owner: string): void {
    this.db
      .prepare("UPDATE inbox_modes SET owner='' WHERE workspace_id=? AND owner=?")
      .run(workspaceId, owner);
  }
  /** The original receipt, not the time a recovery write reached history,
   * orders a continuation against fresh intent across all requesters. */
  private supersededContinuation(s: InboxScope, id: string): boolean {
    const parent = restartSource(id);
    if (parent === undefined) return false;
    return !this.db
      .prepare(`SELECT 1 FROM inbox_inputs parent
      WHERE workspace_id=@workspaceId AND session_id=@sessionId AND input_id=@parent
        AND finished=1 AND canceled=0 AND (NOT EXISTS (
          SELECT 1 FROM inbox_inputs newer WHERE newer.workspace_id=parent.workspace_id
            AND newer.session_id=parent.session_id AND newer.input_id NOT GLOB @restart
            AND newer.kind IN ('human','task') AND newer.rowid>parent.rowid
        ) OR EXISTS (
          SELECT 1 FROM inbox_turn_history WHERE workspace_id=@workspaceId AND session_id=@sessionId
            AND input_id=@id AND submitted=1
        ))`)
      .get({ ...s, id, parent, restart: INTERRUPTED_TURN_CONTINUATION_ID_PREFIX + '*' });
  }
  accept(input: InboxInput): boolean {
    if (input.kind === 'automatic') throw new Error('Automatic work cannot authorize recovery');
    return this.transaction(() => {
      const current = this.state(input);
      if (input.kind === 'automation' && current.paused) return false;
      const old = this.db
        .prepare(
          'SELECT canceled FROM inbox_inputs WHERE workspace_id=? AND session_id=? AND input_id=?'
        )
        .get(input.workspaceId, input.sessionId, input.inputId) as { canceled: number } | undefined;
      const decision = inputAcceptance(old ? old.canceled !== 0 : undefined);
      if (decision !== 'accept') return decision === 'duplicate';
      if (
        (!resumesInbox(input) && current.paused) ||
        this.supersededContinuation(input, input.inputId)
      ) {
        this.tombstone(input, input.inputId, current.revision, current.paused ? 'user_stop' : null);
        return false;
      }
      const observed = input.stopObservation;
      if (observed) {
        // The primary lookup runs before acquiring admission. A competing
        // Stop invalidates that answer, even if another input unpaused us.
        const latest = this.stopBoundary(input.workspaceId, input.sessionId);
        if ((latest?.cancelId ?? null) !== observed.cancelId || observed.membership === 'missing')
          return false;
        if (observed.membership === 'prior') {
          this.tombstone(input, input.inputId, current.revision);
          return false;
        }
      }
      this.db
        .prepare(
          'UPDATE inbox_sessions SET revision=revision+1 WHERE workspace_id=? AND session_id=? AND user_id<>?'
        )
        .run(input.workspaceId, input.sessionId, input.userId);
      if (resumesInbox(input)) {
        this.db
          .prepare('UPDATE inbox_sessions SET paused=0 WHERE workspace_id=? AND session_id=?')
          .run(input.workspaceId, input.sessionId);
      }
      const inputDepth = input.config?.chainDepth ?? 0;
      if (input.kind === 'human') {
        this.db
          .prepare(
            'UPDATE inbox_sessions SET last_chain_depth=? WHERE workspace_id=? AND session_id=?'
          )
          .run(inputDepth, input.workspaceId, input.sessionId);
      } else {
        this.db
          .prepare(
            'UPDATE inbox_sessions SET last_chain_depth=MAX(last_chain_depth,?) WHERE workspace_id=? AND session_id=?'
          )
          .run(inputDepth, input.workspaceId, input.sessionId);
      }
      const revision = current.revision + 1;
      this.db
        .prepare(
          'INSERT INTO inbox_inputs(workspace_id,session_id,user_id,input_id,kind,revision) VALUES(?,?,?,?,?,?)'
        )
        .run(input.workspaceId, input.sessionId, input.userId, input.inputId, input.kind, revision);
      this.db
        .prepare(
          'UPDATE inbox_sessions SET revision=? WHERE workspace_id=? AND session_id=? AND user_id=?'
        )
        .run(revision, input.workspaceId, input.sessionId, input.userId);
      const replaceAutomatic = !!this.db
        .prepare(
          "SELECT 1 FROM inbox_batches WHERE workspace_id=? AND session_id=? AND kind='automatic' AND state='prepared'"
        )
        .get(input.workspaceId, input.sessionId);
      this.supersedePrepared(input, true);
      this.db
        .prepare(
          "UPDATE inbox_intents SET state='superseded' WHERE workspace_id=? AND session_id=? AND user_id=? AND state='depth_limited'"
        )
        .run(input.workspaceId, input.sessionId, input.userId);
      if (replaceAutomatic) {
        const mode = this.db
          .prepare('SELECT owner FROM inbox_modes WHERE workspace_id=?')
          .get(input.workspaceId) as { owner: string } | undefined;
        if (mode?.owner) this.prepare(input, mode.owner);
      }
      return true;
    });
  }
  private requireTurnOwner(workspaceId: string, owner: string, turn: InboxTurnBinding) {
    const active = this.activeExecution(workspaceId, turn.sessionId);
    if (
      !this.currentOwner(workspaceId, owner) ||
      active?.executionId !== turn.executionId ||
      active.inputId !== turn.inputId
    )
      throw new Error('status' in turn ? 'STALE_TURN_DECISION' : 'STALE_TURN_BINDING');
    return active;
  }
  /** Bind only the visible pair, never prompt data or process handles. */
  bindTurn(workspaceId: string, owner: string, binding: InboxTurnBinding, submitted = false): void {
    this.transaction(() => {
      const active = this.requireTurnOwner(workspaceId, owner, binding);
      const result = this.db
        .prepare(`INSERT INTO inbox_turn_history
        (workspace_id,session_id,execution_id,input_id,assistant_id,generation,submitted)
        VALUES(@workspaceId,@sessionId,@executionId,@inputId,@assistantId,@generation,@submitted)
        ON CONFLICT(workspace_id,session_id,execution_id,input_id) DO UPDATE
        SET submitted=MAX(submitted,excluded.submitted)
        WHERE assistant_id=excluded.assistant_id AND generation=excluded.generation AND status IS NULL`)
        .run({ ...binding, workspaceId, submitted: Number(submitted) });
      if (!result.changes) throw new Error('CONFLICTING_TURN_BINDING');
      if (this.inputCanceled(workspaceId, binding.sessionId, binding.inputId))
        this.decideActiveTurn(active, active.executionId, active.inputId, 'canceled');
    });
  }
  /** Old hosts recorded the release and Stop without a reply binding.
   * The caller has verified the open pair under the rewrite lease. Only
   * the latest stopped release can acquire a recovery obligation. */
  retainReleasedStop(
    workspaceId: string,
    owner: string,
    binding: InboxTurnBinding,
    cancelId = `execution:${binding.executionId}`
  ) {
    return this.transaction(() => {
      const { sessionId, executionId, assistantId } = binding;
      if (
        !this.currentOwner(workspaceId, owner) ||
        this.activeTurn(workspaceId, sessionId) ||
        this.pauseTarget(workspaceId, sessionId, assistantId)?.executionId !== executionId
      )
        return;
      const endedAt = Date.parse(this.now());
      const inserted = this.db
        .prepare(`INSERT INTO inbox_turn_history
        (workspace_id,session_id,execution_id,input_id,assistant_id,generation,submitted,status,ended_at)
        SELECT @workspaceId,@sessionId,@executionId,@inputId,@assistantId,@generation,1,'canceled',@endedAt
        FROM inbox_stops WHERE workspace_id=@workspaceId AND session_id=@sessionId
        AND execution_id=@executionId AND cancel_id=@cancelId ON CONFLICT DO NOTHING`)
        .run({ ...binding, workspaceId, cancelId, endedAt });
      if (!inserted.changes) return;
      this.db
        .prepare(`UPDATE inbox_inputs SET canceled=1,cancellation_reason='user_stop'
        WHERE workspace_id=? AND session_id=? AND input_id=?`)
        .run(workspaceId, sessionId, binding.inputId);
      return { ...binding, status: 'canceled' as const, endedAt };
    });
  }
  /** The latest released reply can be stopped directly. Automatic retirement
   * additionally requires the submitted successor of an actual transfer. */
  private cancelReleasedTurn(
    workspaceId: string,
    sessionId: string,
    executionId: string,
    source?: InboxTurnDecision,
    resumeAfter: string | null = null
  ) {
    const inputId = source?.continuedBy ?? null;
    const generation = source?.generation ?? null;
    const endedAt = Date.parse(this.now());
    const row = this.db
      .prepare(`UPDATE inbox_turn_history SET status='canceled',ended_at=@endedAt,resume_after=@resumeAfter
        WHERE workspace_id=@workspaceId AND session_id=@sessionId AND execution_id=@executionId
          AND (@generation IS NULL OR (submitted=1 AND input_id=@inputId AND generation=@generation))
          AND status IS NULL AND assistant_id=(SELECT released_assistant FROM inbox_turn_control
            WHERE workspace_id=@workspaceId AND session_id=@sessionId AND released_execution=@executionId)
        RETURNING session_id AS sessionId,execution_id AS executionId,input_id AS inputId,
          assistant_id AS assistantId,generation,status,ended_at AS endedAt`)
      .get({ workspaceId, sessionId, executionId, inputId, generation, endedAt, resumeAfter }) as
      | InboxTurnDecision
      | undefined;
    return row && resumeAfter ? { ...row, resumeAfter } : row;
  }
  interruptHandoff(
    workspaceId: string,
    owner: string,
    source: InboxTurnDecision,
    resumeAfter: string | null
  ) {
    return this.transaction(() => {
      const { sessionId, executionId } = source;
      if (!this.currentOwner(workspaceId, owner) || this.activeTurn(workspaceId, sessionId)) return;
      return this.cancelReleasedTurn(workspaceId, sessionId, executionId, source, resumeAfter);
    });
  }
  private decideActiveTurn(
    { workspaceId, sessionId }: InboxScope,
    executionId: string,
    inputId: string,
    status: 'handled' | 'canceled'
  ) {
    this.db
      .prepare(`UPDATE inbox_turn_history SET status=?,ended_at=?
      WHERE workspace_id=? AND session_id=? AND execution_id=? AND input_id=? AND status IS NULL`)
      .run(status, Date.parse(this.now()), workspaceId, sessionId, executionId, inputId);
  }
  /** The first committed verdict wins, including a Stop in the same DB. */
  decideTurn(workspaceId: string, owner: string, decision: InboxTurnDecision): InboxTurnDecision {
    return this.transaction(() => {
      this.requireTurnOwner(workspaceId, owner, decision);
      const row = this.db
        .prepare(`UPDATE inbox_turn_history
        SET status=COALESCE(status,@status),ended_at=COALESCE(ended_at,@endedAt)
        WHERE workspace_id=@workspaceId AND session_id=@sessionId AND execution_id=@executionId
          AND input_id=@inputId AND assistant_id=@assistantId AND generation=@generation
        RETURNING status,ended_at AS endedAt`)
        .get({ ...decision, workspaceId }) as
        | Pick<InboxTurnDecision, 'status' | 'endedAt'>
        | undefined;
      if (!row) throw new Error('MISSING_TURN_BINDING');
      return { ...decision, ...row };
    });
  }
  pendingTurns(workspaceId: string, sessionId: string, owner?: string): InboxTurnDecision[] {
    if (owner !== undefined && !this.currentOwner(workspaceId, owner)) return [];
    const rows = this.db
      .prepare(`SELECT session_id AS sessionId,execution_id AS executionId,input_id AS inputId,
      assistant_id AS assistantId,generation,status,ended_at AS endedAt,continued_by,resume_after
      FROM inbox_turn_history WHERE workspace_id=? AND session_id=? AND status IS NOT NULL ORDER BY rowid`)
      .all(workspaceId, sessionId) as (InboxTurnDecision & {
      continued_by: string | null;
      resume_after: string | null;
    })[];
    return rows.map(({ continued_by, resume_after, ...row }) => ({
      ...row,
      ...(continued_by && { continuedBy: continued_by }),
      ...(resume_after && { resumeAfter: resume_after }),
    }));
  }
  acknowledgeTurn(workspaceId: string, owner: string, decision: InboxTurnDecision): void {
    this.db
      .prepare(`DELETE FROM inbox_turn_history
        WHERE workspace_id=@workspaceId AND session_id=@sessionId AND execution_id=@executionId
          AND input_id=@inputId AND assistant_id=@assistantId AND generation=@generation
          AND status=@status AND ended_at=@endedAt AND continued_by IS @continuedBy AND resume_after IS @resumeAfter
          AND EXISTS (SELECT 1 FROM inbox_modes WHERE workspace_id=@workspaceId AND owner=@owner)`)
      .run({
        ...decision,
        workspaceId,
        owner,
        continuedBy: decision.continuedBy ?? null,
        resumeAfter: decision.resumeAfter ?? null,
      });
  }
  adoptExecution(
    previous: InboxInput,
    next: InboxInput,
    executionId: string,
    owner: string,
    binding?: InboxTurnBinding
  ): boolean {
    return this.transaction(() => {
      const current = this.state(previous);
      if (
        previous.workspaceId !== next.workspaceId ||
        previous.sessionId !== next.sessionId ||
        previous.inputId === next.inputId ||
        !this.currentOwner(previous.workspaceId, owner) ||
        current.active_execution !== executionId ||
        current.active_input !== previous.inputId ||
        this.inputCanceled(previous.workspaceId, previous.sessionId, previous.inputId) ||
        current.paused
      )
        return false;
      // A bound execution may only move to another complete binding. Legacy
      // executions without a Roost settlement port have neither row.
      const prior = this.activeTurn(previous.workspaceId, previous.sessionId);
      if (!prior || Boolean(prior.assistantId) !== Boolean(binding)) return false;
      if (
        binding &&
        (binding.sessionId !== next.sessionId ||
          binding.executionId !== executionId ||
          binding.inputId !== next.inputId)
      )
        return false;
      if (
        this.db
          .prepare(
            'SELECT 1 FROM inbox_inputs WHERE workspace_id=? AND session_id=? AND input_id=? AND finished=1'
          )
          .get(next.workspaceId, next.sessionId, next.inputId)
      )
        return false;
      if (!this.accept(next)) return false;
      if (binding) {
        const moved = this.db
          .prepare(`UPDATE inbox_turn_history SET status='handled',ended_at=?,continued_by=?
          WHERE workspace_id=? AND session_id=? AND execution_id=? AND input_id=? AND generation=? AND status IS NULL`)
          .run(
            Date.parse(this.now()),
            next.inputId,
            previous.workspaceId,
            previous.sessionId,
            executionId,
            previous.inputId,
            binding.generation
          );
        if (!moved.changes) throw new Error('STALE_TURN_HANDOFF');
      }
      this.db
        .prepare(
          'UPDATE inbox_inputs SET finished=1 WHERE workspace_id=? AND session_id=? AND input_id=?'
        )
        .run(previous.workspaceId, previous.sessionId, previous.inputId);
      this.db
        .prepare(
          'UPDATE inbox_sessions SET active_execution=NULL,active_input=NULL WHERE workspace_id=? AND session_id=? AND active_execution=?'
        )
        .run(previous.workspaceId, previous.sessionId, executionId);
      this.db
        .prepare(
          'UPDATE inbox_sessions SET active_execution=?,active_input=? WHERE workspace_id=? AND session_id=? AND user_id=?'
        )
        .run(executionId, next.inputId, next.workspaceId, next.sessionId, next.userId);
      if (binding) this.bindTurn(next.workspaceId, owner, binding, true);
      return true;
    });
  }
  inputKind(scope: InboxScope, inputId: string): 'human' | 'task' | 'automation' | undefined {
    const row = this.db
      .prepare(
        'SELECT kind FROM inbox_inputs WHERE workspace_id=? AND session_id=? AND user_id=? AND input_id=? AND canceled=0'
      )
      .get(scope.workspaceId, scope.sessionId, scope.userId, inputId) as
      | { kind: 'human' | 'task' | 'automation' }
      | undefined;
    return row?.kind;
  }
  acceptedAutomationInput(scope: InboxScope, inputId: string): boolean {
    return (
      this.db
        .prepare(
          "SELECT 1 FROM inbox_inputs WHERE workspace_id=? AND session_id=? AND user_id=? AND input_id=? AND kind='automation'"
        )
        .get(scope.workspaceId, scope.sessionId, scope.userId, inputId) !== undefined
    );
  }
  preferredHumanInput(workspaceId: string, sessionId: string): string | undefined {
    const row = this.db
      .prepare(
        "SELECT input_id FROM inbox_inputs WHERE workspace_id=? AND session_id=? AND kind='human' AND canceled=0 AND finished=0 ORDER BY revision LIMIT 1"
      )
      .get(workspaceId, sessionId) as { input_id: string } | undefined;
    return row?.input_id;
  }
  inputCancellationReason(
    workspaceId: string,
    sessionId: string,
    inputId: string
  ): 'user_stop' | undefined {
    const row = this.db
      .prepare(
        'SELECT cancellation_reason FROM inbox_inputs WHERE workspace_id=? AND session_id=? AND input_id=?'
      )
      .get(workspaceId, sessionId, inputId) as { cancellation_reason: string | null } | undefined;
    return row?.cancellation_reason === 'user_stop' ? 'user_stop' : undefined;
  }
  executionRelease(scope: InboxScope, executionId: string): InboxRelease['outcome'] | undefined {
    const row = this.db
      .prepare(
        'SELECT outcome FROM inbox_releases WHERE workspace_id=? AND session_id=? AND user_id=? AND execution_id=?'
      )
      .get(scope.workspaceId, scope.sessionId, scope.userId, executionId) as
      | { outcome: InboxRelease['outcome'] }
      | undefined;
    return row?.outcome;
  }
  /** True once an input finished or was canceled; `begin` never admits it again. */
  inputEnded(workspaceId: string, sessionId: string, inputId: string): boolean {
    const row = this.db
      .prepare(
        'SELECT canceled,finished FROM inbox_inputs WHERE workspace_id=? AND session_id=? AND input_id=?'
      )
      .get(workspaceId, sessionId, inputId) as { canceled: number; finished: number } | undefined;
    return row?.canceled === 1 || row?.finished === 1;
  }
  inputCanceled(workspaceId: string, sessionId: string, inputId: string): boolean {
    const row = this.db
      .prepare(
        'SELECT canceled FROM inbox_inputs WHERE workspace_id=? AND session_id=? AND input_id=?'
      )
      .get(workspaceId, sessionId, inputId) as { canceled: number } | undefined;
    return row?.canceled === 1;
  }
  canSubmit(scope: InboxScope, executionId: string, owner: string): boolean {
    const current = this.state(scope);
    return (
      this.currentOwner(scope.workspaceId, owner) &&
      !current.paused &&
      current.active_execution === executionId &&
      !!current.active_input &&
      !this.supersededContinuation(scope, current.active_input) &&
      !this.inputCanceled(scope.workspaceId, scope.sessionId, current.active_input)
    );
  }
  private supersedePrepared(s: InboxScope, automaticOnly = false): void {
    const filter = automaticOnly ? " AND kind='automatic'" : '';
    this.db
      .prepare(
        `UPDATE inbox_results SET claim=NULL WHERE claim IN(SELECT batch_id FROM inbox_batches WHERE workspace_id=? AND session_id=? AND state='prepared'${filter})`
      )
      .run(s.workspaceId, s.sessionId);
    this.db
      .prepare(
        `UPDATE inbox_batches SET state='superseded' WHERE workspace_id=? AND session_id=? AND state='prepared'${filter}`
      )
      .run(s.workspaceId, s.sessionId);
    this.db
      .prepare(
        "UPDATE inbox_intents SET state='superseded' WHERE workspace_id=? AND session_id=? AND state IN ('pending','prepared')"
      )
      .run(s.workspaceId, s.sessionId);
  }
  /** The most recent release is Stop authority even when diagnostic inserts
   * fail. Older databases fall back to their existing release receipts. */
  private rememberRelease(
    workspaceId: string,
    sessionId: string,
    executionId: string,
    userId: string
  ) {
    this.db
      .prepare(`INSERT INTO inbox_turn_control(workspace_id,session_id,released_execution,released_user,released_assistant)
      SELECT s.workspace_id,s.session_id,s.active_execution,s.user_id,h.assistant_id FROM inbox_sessions s
      LEFT JOIN inbox_turn_history h ON h.workspace_id=s.workspace_id AND h.session_id=s.session_id
        AND h.execution_id=s.active_execution AND h.input_id=s.active_input
      WHERE s.workspace_id=? AND s.session_id=? AND s.active_execution=? AND s.user_id=?
      ON CONFLICT(workspace_id,session_id) DO UPDATE SET released_execution=excluded.released_execution,
        released_user=excluded.released_user,released_assistant=excluded.released_assistant`)
      .run(workspaceId, sessionId, executionId, userId);
  }
  pauseTarget(
    workspaceId: string,
    sessionId: string,
    requestedId: string,
    by: 'reply' | 'execution' = 'reply'
  ): (InboxScope & { executionId: string }) | undefined {
    const active = this.activeTurn(workspaceId, sessionId);
    if (active) {
      // Live handles supply an execution ID. A lookup by reply needs a real
      // binding. Only a legacy release below can lack that evidence.
      const id = by === 'reply' ? active.assistantId : active.executionId;
      if (id === requestedId)
        return { workspaceId, sessionId, userId: active.userId, executionId: active.executionId };
    }
    type ReleaseTarget = {
      user_id: string;
      execution_id: string;
      released_assistant?: string | null;
    };
    const release =
      (this.db
        .prepare(`SELECT released_user AS user_id, released_execution AS execution_id,released_assistant
         FROM inbox_turn_control WHERE workspace_id=? AND session_id=? AND released_execution IS NOT NULL`)
        .get(workspaceId, sessionId) as ReleaseTarget | undefined) ??
      (this.db
        .prepare(
          'SELECT user_id,execution_id FROM inbox_releases WHERE workspace_id=? AND session_id=? ORDER BY rowid DESC LIMIT 1'
        )
        .get(workspaceId, sessionId) as ReleaseTarget | undefined);
    // A Stop aimed at the interrupted owner still applies to its direct
    // restart until submission. A later Stop cannot reach a running child.
    if (
      !release ||
      (active &&
        active.inputId !== `inbox:${release.execution_id}` &&
        (by !== 'reply' || active.submitted || !restartsReply(active.inputId, requestedId)))
    )
      return undefined;
    const id =
      by === 'reply' ? (release.released_assistant ?? release.execution_id) : release.execution_id;
    return id === requestedId
      ? {
          workspaceId,
          sessionId,
          userId: active?.userId ?? release.user_id,
          executionId: release.execution_id,
        }
      : undefined;
  }
  stopBoundary(
    workspaceId: string,
    sessionId: string
  ): (InboxStopBoundary & { cancelId: string }) | undefined {
    return this.db
      .prepare(`SELECT cancel_id AS cancelId,generation,cursor FROM inbox_turn_control
       WHERE workspace_id=? AND session_id=? AND cancel_id IS NOT NULL`)
      .get(workspaceId, sessionId) as (InboxStopBoundary & { cancelId: string }) | undefined;
  }
  private tombstone(
    s: InboxScope,
    id: string,
    revision: number,
    reason: 'user_stop' | null = 'user_stop'
  ) {
    this.db
      .prepare(`INSERT OR IGNORE INTO inbox_inputs(workspace_id,session_id,user_id,input_id,kind,revision,canceled,cancellation_reason)
      VALUES(?,?,?,?,'task',?,1,?)`)
      .run(s.workspaceId, s.sessionId, s.userId, id, revision, reason);
  }
  pause(
    s: InboxScope,
    executionId: string,
    pending: InboxStopInputs = [],
    cancelId = `execution:${executionId}`,
    owner?: string
  ): boolean {
    return this.transaction(() => {
      if (owner && !this.currentOwner(s.workspaceId, owner)) return false;
      const prior = this.db
        .prepare(
          'SELECT execution_id,user_id FROM inbox_stops WHERE workspace_id=? AND session_id=? AND cancel_id=?'
        )
        .get(s.workspaceId, s.sessionId, cancelId) as
        | { execution_id: string; user_id: string }
        | undefined;
      if (prior) {
        if (prior.execution_id !== executionId || prior.user_id !== s.userId)
          throw new Error('CONFLICTING_STOP_RECEIPT');
        return true;
      }
      const current = this.state(s);
      const reply = 'targetTurnId' in pending ? pending.targetTurnId : undefined;
      const target = this.pauseTarget(
        s.workspaceId,
        s.sessionId,
        reply ?? executionId,
        reply ? 'reply' : 'execution'
      );
      if (!target || target.userId !== s.userId || target.executionId !== executionId) return false;
      this.db
        .prepare('INSERT INTO inbox_stops VALUES(?,?,?,?,?,?)')
        .run(s.workspaceId, s.sessionId, cancelId, executionId, s.userId, current.revision);
      this.supersedePrepared(s);
      if (current.active_execution && current.active_input) {
        this.decideActiveTurn(s, current.active_execution, current.active_input, 'canceled');
      } else {
        const interrupted = this.cancelReleasedTurn(s.workspaceId, s.sessionId, executionId);
        if (interrupted)
          this.db
            .prepare(`UPDATE inbox_inputs SET canceled=1,cancellation_reason='user_stop'
          WHERE workspace_id=? AND session_id=? AND input_id=?`)
            .run(s.workspaceId, s.sessionId, interrupted.inputId);
      }
      if ('boundary' in pending) {
        this.db
          .prepare(`INSERT INTO inbox_turn_control(workspace_id,session_id,cancel_id,generation,cursor) VALUES(?,?,?,?,?) ON CONFLICT(workspace_id,session_id) DO UPDATE
          SET cancel_id=excluded.cancel_id,generation=excluded.generation,cursor=excluded.cursor`)
          .run(
            s.workspaceId,
            s.sessionId,
            cancelId,
            pending.boundary.generation,
            pending.boundary.cursor
          );
      }
      const ids = 'ids' in pending ? pending.ids : pending;
      if (ids.length)
        this.db
          .prepare(
            `INSERT OR IGNORE INTO inbox_inputs(workspace_id,session_id,user_id,input_id,kind,revision,canceled,cancellation_reason)
        SELECT ?,?,?,value,'task',?,1,'user_stop' FROM json_each(?)`
          )
          .run(s.workspaceId, s.sessionId, s.userId, current.revision, JSON.stringify(ids));
      this.db
        .prepare(
          `UPDATE inbox_inputs SET canceled=1,cancellation_reason='user_stop'
          WHERE workspace_id=? AND session_id=? AND finished=0
          AND NOT EXISTS (SELECT 1 FROM inbox_turn_history h
            WHERE h.workspace_id=inbox_inputs.workspace_id AND h.session_id=inbox_inputs.session_id
            AND h.input_id=inbox_inputs.input_id AND h.status <> 'canceled')`
        )
        .run(s.workspaceId, s.sessionId);
      this.db
        .prepare(
          'UPDATE inbox_sessions SET paused=1,revision=revision+1 WHERE workspace_id=? AND session_id=?'
        )
        .run(s.workspaceId, s.sessionId);
      return true;
    });
  }
  cancelExecution(
    scope: InboxScope,
    executionId: string,
    owner: string,
    reason?: 'user_stop'
  ): boolean {
    return this.transaction(() => {
      if (!this.currentOwner(scope.workspaceId, owner)) return false;
      // A Steer can change the requester while the interrupt awaits admission.
      const s = this.activeExecution(scope.workspaceId, scope.sessionId);
      if (!s || s.executionId !== executionId || !s.inputId) return false;
      if (
        this.db
          .prepare(`SELECT 1 FROM inbox_turn_history WHERE workspace_id=? AND session_id=?
        AND execution_id=? AND input_id=? AND status <> 'canceled'`)
          .get(s.workspaceId, s.sessionId, executionId, s.inputId)
      )
        return true;
      this.db
        .prepare(
          "INSERT OR IGNORE INTO inbox_inputs(workspace_id,session_id,user_id,input_id,kind,revision,canceled) VALUES(?,?,?,?,'task',?,1)"
        )
        .run(s.workspaceId, s.sessionId, s.userId, s.inputId, this.state(s).revision);
      this.db
        .prepare(
          'UPDATE inbox_inputs SET canceled=1,cancellation_reason=COALESCE(?,cancellation_reason) WHERE workspace_id=? AND session_id=? AND input_id=?'
        )
        .run(reason ?? null, s.workspaceId, s.sessionId, s.inputId);
      this.decideActiveTurn(s, executionId, s.inputId, 'canceled');
      return true;
    });
  }
  abandonInput(
    workspaceId: string,
    sessionId: string,
    inputId: string,
    unlessActive = false
  ): void {
    this.transaction(() => {
      // Admission rejection did not acquire the old owner. Preserve all of its
      // input evidence if a restart reuses that active input's deterministic ID.
      const isActive = !!this.db
        .prepare(
          'SELECT 1 FROM inbox_sessions WHERE workspace_id=? AND session_id=? AND active_input=? AND active_execution IS NOT NULL'
        )
        .get(workspaceId, sessionId, inputId);
      if (unlessActive && isActive) return;
      this.db
        .prepare(
          'UPDATE inbox_inputs SET finished=1,canceled=CASE WHEN ? THEN canceled ELSE 1 END WHERE workspace_id=? AND session_id=? AND input_id=?'
        )
        .run(isActive ? 1 : 0, workspaceId, sessionId, inputId);
      if (!isActive) this.supersedeInput(workspaceId, sessionId, inputId);
    });
  }
  private supersedeInput(workspaceId: string, sessionId: string, inputId: string): void {
    this.db
      .prepare(
        "UPDATE inbox_results SET claim=NULL WHERE claim IN(SELECT batch_id FROM inbox_batches WHERE workspace_id=? AND session_id=? AND input_id=? AND state='prepared')"
      )
      .run(workspaceId, sessionId, inputId);
    this.db
      .prepare(
        "UPDATE inbox_batches SET state='superseded' WHERE workspace_id=? AND session_id=? AND input_id=? AND state='prepared'"
      )
      .run(workspaceId, sessionId, inputId);
    this.db
      .prepare(
        "UPDATE inbox_intents SET state='superseded' WHERE batch_id IN(SELECT batch_id FROM inbox_batches WHERE workspace_id=? AND session_id=? AND input_id=? AND state='superseded') AND state='prepared'"
      )
      .run(workspaceId, sessionId, inputId);
  }
  begin(s: InboxScope, executionId: string, owner?: string): boolean {
    return this.transaction(() => {
      const current = this.state(s);
      if (owner && !this.currentOwner(s.workspaceId, owner)) return false;
      if (!('inputId' in s) || typeof s.inputId !== 'string') return false;
      const input = this.db
        .prepare(
          'SELECT canceled,finished,kind FROM inbox_inputs WHERE workspace_id=? AND session_id=? AND user_id=? AND input_id=?'
        )
        .get(s.workspaceId, s.sessionId, s.userId, s.inputId) as
        | { canceled: number; finished: number; kind: string }
        | undefined;
      if (
        input
          ? input.canceled || input.finished
          : !this.db
              .prepare(
                "SELECT 1 FROM inbox_batches WHERE workspace_id=? AND session_id=? AND user_id=? AND input_id=? AND kind='automatic' AND state='prepared' AND revision=?"
              )
              .get(s.workspaceId, s.sessionId, s.userId, s.inputId, current.revision)
      )
        return false;
      if (
        current.paused ||
        (input?.kind === 'automation' && this.preferredHumanInput(s.workspaceId, s.sessionId)) ||
        this.db
          .prepare(
            'SELECT 1 FROM inbox_sessions WHERE workspace_id=? AND session_id=? AND active_execution IS NOT NULL'
          )
          .get(s.workspaceId, s.sessionId)
      )
        return false;
      return (
        this.db
          .prepare(
            'UPDATE inbox_sessions SET active_execution=?,active_input=? WHERE workspace_id=? AND session_id=? AND user_id=? AND active_execution IS NULL'
          )
          .run(executionId, 'inputId' in s ? s.inputId : null, s.workspaceId, s.sessionId, s.userId)
          .changes === 1
      );
    });
  }
  /**
   * Undo `begin` for an execution that submitted nothing and acquired nothing,
   * such as a turn whose machine access is still unverified. No release receipt is
   * written and the input stays unfinished, so the same execution id may begin it
   * again; prepared batch claims stay with the input.
   */
  withdraw(s: InboxScope & { inputId: string }, executionId: string): boolean {
    return this.transaction(() => {
      const current = this.state(s);
      if (current.active_execution !== executionId || current.active_input !== s.inputId)
        return false;
      const used = this.db
        .prepare(
          `SELECT 1 FROM inbox_releases WHERE workspace_id=? AND session_id=? AND execution_id=?
           UNION ALL SELECT 1 FROM inbox_batches WHERE workspace_id=? AND session_id=? AND input_id=? AND state NOT IN ('prepared','superseded')
           UNION ALL SELECT 1 FROM inbox_turn_history WHERE workspace_id=? AND session_id=? AND execution_id=? AND (status IS NOT NULL OR submitted=1)`
        )
        .get(
          s.workspaceId,
          s.sessionId,
          executionId,
          s.workspaceId,
          s.sessionId,
          s.inputId,
          s.workspaceId,
          s.sessionId,
          executionId
        );
      if (used) return false;
      this.db
        .prepare(
          `DELETE FROM inbox_turn_history WHERE workspace_id=? AND session_id=? AND execution_id=? AND input_id=? AND status IS NULL AND submitted=0`
        )
        .run(s.workspaceId, s.sessionId, executionId, s.inputId);
      return (
        this.db
          .prepare(
            'UPDATE inbox_sessions SET active_execution=NULL,active_input=NULL WHERE workspace_id=? AND session_id=? AND active_execution=?'
          )
          .run(s.workspaceId, s.sessionId, executionId).changes === 1
      );
    });
  }
  /** Resolve the visible reply in the same observation as the current input.
   * Steer can replace both without changing the execution ID. */
  private activeTurn(workspaceId: string, sessionId: string) {
    return this.db
      .prepare(`SELECT s.user_id AS userId, s.active_execution AS executionId,
        COALESCE(s.active_input,'') AS inputId, h.assistant_id AS assistantId, h.submitted
        FROM inbox_sessions s LEFT JOIN inbox_turn_history h
          ON h.workspace_id=s.workspace_id AND h.session_id=s.session_id
         AND h.execution_id=s.active_execution AND h.input_id=s.active_input
        WHERE s.workspace_id=? AND s.session_id=? AND s.active_execution IS NOT NULL`)
      .get(workspaceId, sessionId) as
      | {
          userId: string;
          executionId: string;
          inputId: string;
          assistantId: string | null;
          submitted: number | null;
        }
      | undefined;
  }
  activeExecution(workspaceId: string, sessionId: string) {
    const active = this.activeTurn(workspaceId, sessionId);
    if (!active) return;
    const { userId, inputId, executionId } = active;
    return { workspaceId, sessionId, userId, inputId, executionId };
  }
  release(event: InboxRelease): void {
    this.transaction(() => {
      const existing = this.db
        .prepare(
          'SELECT outcome,user_id FROM inbox_releases WHERE workspace_id=? AND session_id=? AND execution_id=?'
        )
        .get(event.workspaceId, event.sessionId, event.executionId) as
        | { outcome: string; user_id: string }
        | undefined;
      if (existing) {
        if (existing.outcome !== event.outcome || existing.user_id !== event.userId)
          getLogger('inbox').warn(
            `[${event.sessionId}] Conflicting release receipt ignored; keeping the first receipt`
          );
        return;
      }
      const current = this.state(event);
      if (current.active_execution !== event.executionId) return;
      const watermark = (event.releaseWatermark ??= this.watermark(event));
      this.supersedeInput(event.workspaceId, event.sessionId, event.inputId);
      this.rememberRelease(event.workspaceId, event.sessionId, event.executionId, event.userId);
      this.writeDiagnostic(() => {
        this.db
          .prepare('INSERT INTO inbox_releases VALUES(?,?,?,?,?,?)')
          .run(
            event.workspaceId,
            event.sessionId,
            event.userId,
            event.executionId,
            event.outcome,
            watermark
          );
      });
      this.db
        .prepare(
          'UPDATE inbox_sessions SET active_execution=NULL,active_input=NULL WHERE workspace_id=? AND session_id=? AND user_id=?'
        )
        .run(event.workspaceId, event.sessionId, event.userId);
      this.db
        .prepare(
          'UPDATE inbox_inputs SET finished=1 WHERE workspace_id=? AND session_id=? AND input_id=?'
        )
        .run(event.workspaceId, event.sessionId, event.inputId);
      const accepted = this.db
        .prepare(
          'SELECT revision FROM inbox_inputs WHERE workspace_id=? AND session_id=? AND input_id=?'
        )
        .get(event.workspaceId, event.sessionId, event.inputId) as { revision: number } | undefined;
      const prepared = this.db
        .prepare(
          'SELECT revision FROM inbox_batches WHERE workspace_id=? AND session_id=? AND input_id=?'
        )
        .get(event.workspaceId, event.sessionId, event.inputId) as { revision: number } | undefined;
      if (
        event.outcome !== 'normal' ||
        current.paused ||
        (accepted ?? prepared)?.revision !== current.revision
      )
        return;
      const releaseDepth = event.config?.chainDepth ?? 0;
      if (event.kind === 'human') {
        this.db
          .prepare(
            'UPDATE inbox_sessions SET last_chain_depth=? WHERE workspace_id=? AND session_id=?'
          )
          .run(releaseDepth, event.workspaceId, event.sessionId);
      } else if (!this.preferredHumanInput(event.workspaceId, event.sessionId)) {
        this.db
          .prepare(
            'UPDATE inbox_sessions SET last_chain_depth=MAX(last_chain_depth,?) WHERE workspace_id=? AND session_id=?'
          )
          .run(releaseDepth, event.workspaceId, event.sessionId);
      }
      this.requestAutomatic(event, event.config, event.executionId);
    });
  }
  private writeDiagnostic(write: () => void): void {
    try {
      write();
    } catch (cause) {
      getLogger('inbox').warn(`Inbox diagnostic write failed; continuing: ${String(cause)}`);
    }
  }
  private watermark(s: InboxScope): number {
    return (
      this.db
        .prepare(
          'SELECT COALESCE(MAX(sequence),0) AS value FROM inbox_results WHERE workspace_id=? AND session_id=? AND user_id=?'
        )
        .get(s.workspaceId, s.sessionId, s.userId) as { value: number }
    ).value;
  }
  private hasOperationsTable(): boolean {
    if (this.operationsTablePresent) return true;
    const exists = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operations'").get()
    );
    if (exists) this.operationsTablePresent = true;
    return exists;
  }
  private available(s: InboxScope, watermark: number, automatic: boolean): InboxMember[] {
    const joinOps = this.hasOperationsTable();
    return this.db
      .prepare(
        joinOps
          ? `SELECT r.sequence,r.operation_id,r.operation_kind,r.source_turn_id,o.frozen_config_json,r.created_at,r.completed_at,r.chain_depth,r.completion_json FROM inbox_results r LEFT JOIN operations o ON o.requester_session_id=r.session_id AND o.operation_id=r.operation_id WHERE r.workspace_id=? AND r.session_id=? AND r.user_id=? AND r.sequence<=? AND r.consumed=0 AND r.claim IS NULL ${automatic ? 'AND r.automatic_eligible=1' : ''} ORDER BY r.sequence`
          : `SELECT sequence,operation_id,operation_kind,source_turn_id,created_at,completed_at,chain_depth,completion_json FROM inbox_results WHERE workspace_id=? AND session_id=? AND user_id=? AND sequence<=? AND consumed=0 AND claim IS NULL ${automatic ? 'AND automatic_eligible=1' : ''} ORDER BY sequence`
      )
      .all(s.workspaceId, s.sessionId, s.userId, watermark)
      .map((row) => this.decodeMember(row));
  }
  private decodeMember(row: unknown): InboxMember {
    const r = MemberRow.parse(row);
    const completion = LodyOperationCompletionSchema.parse(
      JSON.parse(r.completion_json)
    ) as LodyOperationCompletion;
    const normalizedOperationId = normalizeDirectTurnOperationId(r.operation_id);
    let originThreadId: string | undefined;
    if (r.frozen_config_json) {
      try {
        const parsed = JSON.parse(r.frozen_config_json) as { originThreadId?: unknown };
        if (typeof parsed.originThreadId === 'string' && parsed.originThreadId.trim().length > 0) {
          originThreadId = parsed.originThreadId.trim();
        }
      } catch {}
    } else if (normalizedOperationId.startsWith('direct-turn-') && this.hasOperationsTable()) {
      const firstTargetId =
        completion.type === 'result' ? completion.value.items[0]?.target?.sessionId : undefined;
      const targetSessionId = typeof firstTargetId === 'string' ? firstTargetId : '';
      if (targetSessionId) {
        try {
          const priorOp = this.db
            .prepare(
              `SELECT o.frozen_config_json FROM operations o
               JOIN inbox_results ir ON ir.sequence = ?
               WHERE o.requester_session_id = ir.session_id AND o.items_json LIKE ?
               ORDER BY o.created_at DESC LIMIT 1`
            )
            .get(r.sequence, `%"sessionId":${JSON.stringify(targetSessionId)}%`) as
            | { frozen_config_json: string }
            | undefined;
          if (priorOp?.frozen_config_json) {
            const parsed = JSON.parse(priorOp.frozen_config_json) as { originThreadId?: unknown };
            if (
              typeof parsed.originThreadId === 'string' &&
              parsed.originThreadId.trim().length > 0
            ) {
              originThreadId = parsed.originThreadId.trim();
            }
          }
        } catch {}
      }
    }
    return {
      sequence: r.sequence,
      operationId: normalizedOperationId,
      operationKind: r.operation_kind,
      ...(r.created_at ? { createdAt: r.created_at } : {}),
      ...(r.completed_at ? { completedAt: r.completed_at } : {}),
      ...(r.source_turn_id ? { sourceTurnId: r.source_turn_id } : {}),
      ...(originThreadId ? { originThreadId } : {}),
      chainDepth: r.chain_depth,
      completion,
    };
  }
  /** Automatic continuations refused by the chain cap whose Session has not been told yet. */
  depthLimitedIntents(workspaceId: string): DepthLimitedIntent[] {
    return this.db
      .prepare(
        `SELECT i.intent_id AS intentId,i.session_id AS sessionId,
          (SELECT COUNT(*) FROM inbox_results r WHERE r.workspace_id=i.workspace_id AND r.session_id=i.session_id
            AND r.user_id=i.user_id AND r.consumed=0 AND r.claim IS NULL) AS pendingResults
        FROM inbox_intents i WHERE i.workspace_id=? AND i.state='depth_limited' ORDER BY i.rowid`
      )
      .all(workspaceId) as DepthLimitedIntent[];
  }
  acknowledgeDepthLimited(intentId: string): void {
    this.db
      .prepare(
        "UPDATE inbox_intents SET state='depth_limited_reported' WHERE intent_id=? AND state='depth_limited'"
      )
      .run(intentId);
  }
  pending(workspaceId: string): Array<{ intentId: string; input: InboxInput }> {
    return this.db
      .prepare(
        "SELECT intent_id,input_json FROM inbox_intents WHERE workspace_id=? AND state IN ('pending','prepared') ORDER BY rowid"
      )
      .all(workspaceId)
      .map((row) => {
        const r = row as { intent_id: string; input_json: string };
        return { intentId: r.intent_id, input: JSON.parse(r.input_json) as InboxInput };
      });
  }
  prepare(
    input: InboxInput,
    owner: string,
    intentId?: string,
    onDepthLimited?: () => void
  ): InboxBatch | undefined {
    let depthLimited = false;
    const batch = this.transaction(() => {
      if (!this.currentOwner(input.workspaceId, owner)) return undefined;
      const current = this.state(input);
      if (current.paused) return undefined;
      const existing = this.db
        .prepare(
          "SELECT * FROM inbox_batches WHERE workspace_id=? AND session_id=? AND input_id=? AND state<>'superseded'"
        )
        .get(input.workspaceId, input.sessionId, input.inputId);
      if (existing) {
        const batch = this.decodeBatch(existing);
        return batch.state === 'prepared' ? batch : undefined;
      }
      const intent = intentId
        ? (this.db
            .prepare("SELECT watermark FROM inbox_intents WHERE intent_id=? AND state='pending'")
            .get(intentId) as { watermark: number } | undefined)
        : undefined;
      if (
        input.kind !== 'automatic' &&
        !this.db
          .prepare(
            'SELECT 1 FROM inbox_inputs WHERE workspace_id=? AND session_id=? AND input_id=? AND user_id=? AND canceled=0 AND finished=0'
          )
          .get(input.workspaceId, input.sessionId, input.inputId, input.userId)
      )
        return undefined;
      if (
        input.kind === 'automatic' &&
        (!intent ||
          current.active_execution ||
          this.db
            .prepare(
              'SELECT 1 FROM inbox_inputs WHERE workspace_id=? AND session_id=? AND canceled=0 AND finished=0'
            )
            .get(input.workspaceId, input.sessionId))
      )
        return undefined;
      // Wake eligibility triggers admission; membership includes the whole available queue.
      // Freeze the watermark only when the batch is claimed, never at intent creation.
      const watermark = this.watermark(input);
      const members =
        input.kind === 'automatic' && !this.available(input, watermark, true).length
          ? []
          : this.available(input, watermark, false);
      if (!members.length) {
        if (intentId)
          this.db
            .prepare(
              "UPDATE inbox_intents SET state='settled_empty' WHERE intent_id=? AND state='pending'"
            )
            .run(intentId);
        return undefined;
      }
      const chainDepth = batchDepth(
        input,
        members.map((m) => m.chainDepth),
        current.last_chain_depth
      );
      if (input.kind === 'automatic' && chainDepth > LODY_MAX_CHAIN_DEPTH) {
        this.db
          .prepare("UPDATE inbox_intents SET state='depth_limited' WHERE intent_id=?")
          .run(intentId);
        depthLimited = true;
        return undefined;
      }
      const batchId = randomUUID();
      this.db
        .prepare(
          'INSERT INTO inbox_batches(batch_id,workspace_id,session_id,user_id,input_id,kind,config_json,revision,owner,watermark,member_count,chain_depth) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)'
        )
        .run(
          batchId,
          input.workspaceId,
          input.sessionId,
          input.userId,
          input.inputId,
          input.kind,
          JSON.stringify(input.config),
          current.revision,
          owner,
          watermark,
          members.length,
          chainDepth
        );
      for (const member of members) {
        this.db.prepare('INSERT INTO inbox_members VALUES(?,?)').run(batchId, member.sequence);
        if (
          this.db
            .prepare(
              'UPDATE inbox_results SET claim=? WHERE sequence=? AND claim IS NULL AND consumed=0'
            )
            .run(batchId, member.sequence).changes !== 1
        )
          throw new Error('Inbox claim lost');
      }
      if (intentId)
        this.db
          .prepare(
            "UPDATE inbox_intents SET state='prepared',batch_id=?,watermark=? WHERE intent_id=?"
          )
          .run(batchId, watermark, intentId);
      return this.getBatch(batchId, input);
    });
    if (depthLimited) onDepthLimited?.();
    return batch;
  }
  fence(batch: InboxBatch, executionId: string): boolean {
    return this.transaction(() => {
      const current = this.state(batch);
      const count = (
        this.db
          .prepare('SELECT COUNT(*) AS value FROM inbox_results WHERE claim=? AND consumed=0')
          .get(batch.batchId) as { value: number }
      ).value;
      if (
        !canFenceBatch(
          current,
          batch,
          executionId,
          this.currentOwner(batch.workspaceId, batch.owner),
          this.inputCanceled(batch.workspaceId, batch.sessionId, batch.inputId),
          count
        )
      )
        return false;
      return (
        this.db
          .prepare(
            "UPDATE inbox_batches SET state='submitting' WHERE batch_id=? AND state='prepared' AND owner=? AND revision=? AND member_count=?"
          )
          .run(batch.batchId, batch.owner, batch.revision, count).changes === 1
      );
    });
  }
  settle(batch: InboxBatch, outcome: 'submitted' | 'unknown' | 'settled', cause?: string): void {
    this.transaction(() => {
      const before = this.getBatch(batch.batchId, batch);
      if (!before || before.state === 'superseded' || before.state === 'prepared') return;
      if (before.state === 'unknown' || before.state === 'settled') return;
      this.db
        .prepare('UPDATE inbox_batches SET state=?,cause=COALESCE(?,cause) WHERE batch_id=?')
        .run(outcome, cause ?? null, batch.batchId);
      this.db
        .prepare(
          'UPDATE inbox_results SET consumed=1,consumed_at=COALESCE(consumed_at,?) WHERE claim=?'
        )
        .run(this.now(), batch.batchId);
      this.db
        .prepare("UPDATE inbox_intents SET state='settled' WHERE batch_id=? AND state='prepared'")
        .run(batch.batchId);
    });
  }
  getBatch(id: string, scope: InboxScope): InboxBatch | undefined {
    const row = this.db
      .prepare(
        'SELECT * FROM inbox_batches WHERE batch_id=? AND workspace_id=? AND session_id=? AND user_id=?'
      )
      .get(id, scope.workspaceId, scope.sessionId, scope.userId);
    return row ? this.decodeBatch(row) : undefined;
  }
  historyReceipts(workspaceId: string): InboxBatch[] {
    return this.db
      .prepare(
        "SELECT * FROM inbox_batches WHERE workspace_id=? AND state IN ('submitted','unknown','settled','superseded')"
      )
      .all(workspaceId)
      .map((row) => this.decodeBatch(row));
  }
  members(batch: InboxBatch, after = 0, limit = 50): InboxMember[] {
    const joinOps = this.hasOperationsTable();
    return this.db
      .prepare(
        joinOps
          ? 'SELECT r.sequence,r.operation_id,r.operation_kind,r.source_turn_id,o.frozen_config_json,r.created_at,r.completed_at,r.chain_depth,r.completion_json FROM inbox_results r JOIN inbox_members m USING(sequence) LEFT JOIN operations o ON o.requester_session_id=r.session_id AND o.operation_id=r.operation_id WHERE m.batch_id=? AND r.sequence>? ORDER BY r.sequence LIMIT ?'
          : 'SELECT r.sequence,r.operation_id,r.operation_kind,r.source_turn_id,r.created_at,r.completed_at,r.chain_depth,r.completion_json FROM inbox_results r JOIN inbox_members m USING(sequence) WHERE m.batch_id=? AND r.sequence>? ORDER BY r.sequence LIMIT ?'
      )
      .all(batch.batchId, after, limit)
      .map((row) => this.decodeMember(row));
  }
  /** Unclaimed, unconsumed completed results waiting in this Session's Inbox. */
  unreadCompleted(scope: InboxScope, limit = 20): UnreadInboxSnapshot {
    const members = this.db
      .prepare(
        'SELECT sequence,operation_id,operation_kind,source_turn_id,created_at,completed_at,chain_depth,completion_json FROM inbox_results WHERE workspace_id=? AND session_id=? AND user_id=? AND consumed=0 AND claim IS NULL ORDER BY sequence LIMIT ?'
      )
      .all(scope.workspaceId, scope.sessionId, scope.userId, limit)
      .map((row) => this.decodeMember(row));
    const total =
      members.length < limit
        ? members.length
        : (
            this.db
              .prepare(
                'SELECT COUNT(*) AS value FROM inbox_results WHERE workspace_id=? AND session_id=? AND user_id=? AND consumed=0 AND claim IS NULL'
              )
              .get(scope.workspaceId, scope.sessionId, scope.userId) as { value: number }
          ).value;
    return { members, total };
  }
  /**
   * Acknowledge an unclaimed finished Operation after the requester explicitly
   * read its terminal state, avoiding redundant automatic wake-up batches.
   * Already-claimed batches are left intact so fencing invariants stay exact.
   */
  acknowledgeOperation(scope: InboxScope, operationId: string): boolean {
    return this.transaction(() => {
      const changes = this.db
        .prepare(
          'UPDATE inbox_results SET consumed=1,consumed_at=COALESCE(consumed_at,?) WHERE workspace_id=? AND session_id=? AND user_id=? AND operation_id=? AND consumed=0 AND claim IS NULL'
        )
        .run(this.now(), scope.workspaceId, scope.sessionId, scope.userId, operationId).changes;
      return changes > 0;
    });
  }
  /**
   * Persist completely read target assistant turns for active unclaimed results
   * and acknowledge every unclaimed result whose succeeded items have all been
   * read in full. Operations with errors, failures, cancellations, or unread
   * sibling items stay unconsumed.
   */
  acknowledgeReadAssistantTurns(
    scope: InboxScope,
    targetSessionId: string,
    assistantTurnIds: readonly string[]
  ): string[] {
    if (assistantTurnIds.length === 0) return [];
    return this.transaction(() => {
      const unread = this.unreadCompleted(scope, 100).members;
      if (unread.length === 0) {
        this.db
          .prepare(
            'DELETE FROM inbox_read_turns WHERE workspace_id=? AND session_id=? AND user_id=?'
          )
          .run(scope.workspaceId, scope.sessionId, scope.userId);
        return [];
      }
      const incoming = new Set(assistantTurnIds);
      const relevantTargets = new Set<string>();
      for (const member of unread) {
        if (member.completion.type !== 'result') continue;
        for (const item of member.completion.value.items) {
          if (item.status === 'succeeded' && item.target?.sessionId && item.assistantTurnId) {
            relevantTargets.add(`${item.target.sessionId}\0${item.assistantTurnId}`);
          }
        }
      }
      const matchedIncoming = [...incoming].filter((turnId) =>
        relevantTargets.has(`${targetSessionId}\0${turnId}`)
      );
      if (matchedIncoming.length === 0) return [];
      const insertRead = this.db.prepare(
        'INSERT OR IGNORE INTO inbox_read_turns(workspace_id,session_id,user_id,target_session_id,assistant_turn_id) VALUES(?,?,?,?,?)'
      );
      for (const turnId of matchedIncoming) {
        insertRead.run(scope.workspaceId, scope.sessionId, scope.userId, targetSessionId, turnId);
      }
      const readKeys = new Set(
        (
          this.db
            .prepare(
              'SELECT target_session_id,assistant_turn_id FROM inbox_read_turns WHERE workspace_id=? AND session_id=? AND user_id=?'
            )
            .all(scope.workspaceId, scope.sessionId, scope.userId) as Array<{
            target_session_id: string;
            assistant_turn_id: string;
          }>
        ).map((row) => `${row.target_session_id}\0${row.assistant_turn_id}`)
      );
      const acknowledged: string[] = [];
      const remainingKeys = new Set<string>();
      for (const member of unread) {
        if (member.completion.type !== 'result' || member.completion.value.items.length === 0) {
          continue;
        }
        const items = member.completion.value.items;
        const allRead = items.every(
          (item) =>
            item.status === 'succeeded' &&
            typeof item.target?.sessionId === 'string' &&
            typeof item.assistantTurnId === 'string' &&
            readKeys.has(`${item.target.sessionId}\0${item.assistantTurnId}`)
        );
        if (allRead) {
          const changes = this.db
            .prepare(
              'UPDATE inbox_results SET consumed=1,consumed_at=COALESCE(consumed_at,?) WHERE sequence=? AND consumed=0 AND claim IS NULL'
            )
            .run(this.now(), member.sequence).changes;
          if (changes > 0) {
            acknowledged.push(member.operationId);
            continue;
          }
        }
        for (const item of items) {
          if (item.status === 'succeeded' && item.target?.sessionId && item.assistantTurnId) {
            remainingKeys.add(`${item.target.sessionId}\0${item.assistantTurnId}`);
          }
        }
      }
      if (acknowledged.length > 0) {
        const prune = this.db.prepare(
          'DELETE FROM inbox_read_turns WHERE workspace_id=? AND session_id=? AND user_id=? AND target_session_id=? AND assistant_turn_id=?'
        );
        for (const key of readKeys) {
          if (remainingKeys.has(key)) continue;
          const sep = key.indexOf('\0');
          prune.run(
            scope.workspaceId,
            scope.sessionId,
            scope.userId,
            key.slice(0, sep),
            key.slice(sep + 1)
          );
        }
      }
      return acknowledged;
    });
  }
  memberSources(batch: InboxBatch): Array<{ sequence: number; sourceTurnId?: string }> {
    return (
      this.db
        .prepare(
          'SELECT r.sequence,r.source_turn_id FROM inbox_results r JOIN inbox_members m USING(sequence) WHERE m.batch_id=? ORDER BY r.sequence'
        )
        .all(batch.batchId) as { sequence: number; source_turn_id: string | null }[]
    ).map((row) => ({
      sequence: row.sequence,
      ...(row.source_turn_id ? { sourceTurnId: row.source_turn_id } : {}),
    }));
  }
  narrow(batch: InboxBatch, executionId: string, drop: readonly number[]): InboxBatch | undefined {
    return this.transaction(() => {
      const current = this.state(batch);
      const stored = this.getBatch(batch.batchId, batch);
      if (
        !stored ||
        stored.state !== 'prepared' ||
        current.active_execution !== executionId ||
        current.active_input !== batch.inputId
      )
        return undefined;
      const removed = new Set(drop);
      const members = this.memberSources(batch);
      const kept = members.filter((member) => !removed.has(member.sequence)).length;
      if (!kept) return undefined;
      for (const member of members) {
        if (!removed.has(member.sequence)) continue;
        this.db
          .prepare('DELETE FROM inbox_members WHERE batch_id=? AND sequence=?')
          .run(batch.batchId, member.sequence);
        this.db
          .prepare(
            'UPDATE inbox_results SET claim=NULL WHERE sequence=? AND claim=? AND consumed=0'
          )
          .run(member.sequence, batch.batchId);
      }
      this.db
        .prepare('UPDATE inbox_batches SET member_count=? WHERE batch_id=?')
        .run(kept, batch.batchId);
      return this.getBatch(batch.batchId, batch);
    });
  }
  private decodeBatch(row: unknown): InboxBatch {
    const r = BatchRow.parse(row);
    return {
      workspaceId: r.workspace_id,
      sessionId: r.session_id,
      userId: r.user_id,
      inputId: r.input_id,
      kind: r.kind,
      config: JSON.parse(r.config_json),
      batchId: r.batch_id,
      revision: r.revision,
      owner: r.owner,
      watermark: r.watermark,
      memberCount: r.member_count,
      chainDepth: r.chain_depth,
      state: r.state,
    };
  }
}
