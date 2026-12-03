import { SessionInputAttachmentsSchema } from '@/lib/session-input-content';
import {
  AgentMessageAuthorSchema,
  AgentRoleSnapshotSchema,
  buildAgentMessageAuthor,
  MemoryBindingSchema,
  type SessionTurnInputConfig,
} from '@lody/shared';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { buildDirectChildCompletionOperationId, InboxSqlite } from './inbox/sqlite';
import type { InboxBatch, InboxScope } from './inbox/model';
import { cancelManuallyStoppedTargets } from './inbox/rules';
import { reboundOutputPreview } from './output-preview';

import type Database from 'better-sqlite3';
import { z } from 'zod';
import { OrchestrationConnection } from './platform/database';

import { discoveryCursor, DiscoveryPageShape } from '@/lib/discovery-query';
import {
  describeLodyChainBudget,
  LODY_OPERATION_COMMAND_MAX_BYTES,
  LODY_OPERATION_COMPLETION_MAX_BYTES,
  LodyOperationIdSchema,
  LodyOperationCompletionSchema as OperationCompletionSchema,
  LodyOperationItemSchema as OperationItemSchema,
  type FrozenOperationContinuationConfig,
  type LodyError,
  type LodyOperationCompletion,
  type LodyOperationItemResult,
  type LodyOperationKind,
  type LodyOperationSnapshot,
  type MachineId,
  type SessionId,
  type StoredLodyOperation,
  type WorkspaceId,
} from '@lody/shared';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';

export const OperationListQuerySchema = z
  .object({
    limit: DiscoveryPageShape.limit,
    cursor: DiscoveryPageShape.cursor,
    state: z.enum(['active', 'finished']).optional(),
  })
  .strict();
export type OperationListQuery = z.input<typeof OperationListQuerySchema>;

const DAY_MS = 24 * 60 * 60 * 1_000;
const TERMINAL_RETENTION_MS = 7 * DAY_MS;
export const MATERIALIZATION_CLAIM_MS = 60_000;
const OperationKindSchema = z.enum([
  'session_create',
  'session_create_many',
  'session_chat',
  'session_chat_many',
]);

const FrozenConfigSchema = z
  .object({
    agentConfigId: z.string().optional(),
    inputConfig: z.record(z.string(), z.unknown()),
    sourceTurnId: z.string().trim().min(1).optional(),
    originThreadId: z.string().trim().min(1).max(320).optional(),
    notificationOriginTurnIds: z.array(z.string().min(1)).optional(),
    targetDispatchConfigs: z
      .array(
        z
          .object({
            mcpServerIds: z.array(z.string()).optional(),
            modeId: z.string().optional(),
            builtinDefaultModeId: z.string().optional(),
            inheritedBuiltinDefaultModeId: z.string().optional(),
            inheritedDispatchConfig: z
              .object({
                modeId: z.string().optional(),
                modelId: z.string().optional(),
                configOptionValues: z
                  .record(z.string(), z.union([z.string(), z.boolean()]))
                  .optional(),
              })
              .strict()
              .optional(),
            modelId: z.string().optional(),
            configOptionValues: z.record(z.string(), z.union([z.string(), z.boolean()])).optional(),
            memory: MemoryBindingSchema.optional(),
            inheritSessionDefaults: z.literal(false).optional(),
          })
          // Older stored configs may still carry `taskToolsEnabled`; drop it.
          .strip()
          .nullable()
      )
      .optional(),
  })
  .strict();

const OperationRowSchema = z
  .object({
    workspace_id: z.string(),
    owner_machine_id: z.string(),
    requester_session_id: z.string(),
    requester_user_id: z.string(),
    operation_id: LodyOperationIdSchema,
    kind: OperationKindSchema,
    fingerprint: z.string(),
    canonical_command_json: z.string(),
    frozen_config_json: z.string(),
    initiator_chain_depth: z.number().int().nonnegative(),
    created_at: z.string(),
    deadline_at: z.string(),
    state: z.enum(['active', 'finished']),
    items_json: z.string(),
    completion_json: z.string().nullable(),
    finished_at: z.string().nullable(),
  })
  .strict();

export class LodyOperationStoreError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean
  ) {
    super(message);
    this.name = 'LodyOperationStoreError';
  }

  toLodyError(): LodyError {
    return { code: this.code, message: this.message, retryable: this.retryable };
  }
}

/** SQLITE_BUSY-family write-lock contention; inherently retryable. */
export const isOperationStoreBusyError = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return code === 'SQLITE_BUSY' || code === 'SQLITE_BUSY_SNAPSHOT';
};

const BUSY_RETRY_DELAYS_MS = [100, 300, 900];

/**
 * Run a synchronous store interaction, retrying SQLITE_BUSY contention with a
 * short backoff. Store operations are idempotent by design, and a busy
 * transaction commits nothing, so a wholesale retry is safe. Exhausted retries
 * surface as a retryable STORE_BUSY error instead of a raw driver error.
 * Only use this from subprocess boundaries (MCP tools); daemon paths must not
 * add blocking waits on top of the driver's busy_timeout.
 */
export const runWithOperationStoreBusyRetry = async <T>(
  run: () => T,
  options: { delaysMs?: number[]; sleep?: (ms: number) => Promise<void> } = {}
): Promise<T> => {
  const delays = options.delaysMs ?? BUSY_RETRY_DELAYS_MS;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt += 1) {
    try {
      return run();
    } catch (error) {
      if (!isOperationStoreBusyError(error)) throw error;
      const delayMs = delays[attempt];
      if (delayMs === undefined) {
        throw new LodyOperationStoreError(
          'STORE_BUSY',
          'The local Operation store is busy; retry the command.',
          true
        );
      }
      await sleep(delayMs);
    }
  }
};

const parseJson = <T>(text: string, schema: z.ZodType<T>, label: string): T => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid ${label} JSON`, { cause: error });
  }
  return schema.parse(parsed);
};

const normalizeCanonicalValue = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(normalizeCanonicalValue);
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .filter((key) => record[key] !== undefined)
        .map((key) => [key, normalizeCanonicalValue(record[key])])
    );
  }
  return value;
};

const truncateUtf8 = (value: string, maxBytes: number) => {
  const originalBytes = Buffer.byteLength(value, 'utf8');
  if (originalBytes <= maxBytes) return { value, omittedBytes: 0 };
  const marker = maxBytes >= 5 ? '\n…\n' : '';
  const chars = Array.from(value);
  const render = (keptCharacters: number) => {
    const headCount = Math.ceil(keptCharacters / 2);
    const tailCount = keptCharacters - headCount;
    return `${chars.slice(0, headCount).join('')}${marker}${chars
      .slice(chars.length - tailCount)
      .join('')}`;
  };
  let low = 0;
  let high = chars.length;
  let keptCharacters = 0;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (Buffer.byteLength(render(middle), 'utf8') <= maxBytes) {
      keptCharacters = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  const headCount = Math.ceil(keptCharacters / 2);
  const tailCount = keptCharacters - headCount;
  const kept = `${chars.slice(0, headCount).join('')}${chars.slice(chars.length - tailCount).join('')}`;
  return {
    value: render(keptCharacters),
    omittedBytes: originalBytes - Buffer.byteLength(kept, 'utf8'),
  };
};

const boundCompletionFreeText = (
  completion: LodyOperationCompletion,
  maxBytesPerText: number
): LodyOperationCompletion => {
  let omittedBytes = 0;
  const boundError = (error: LodyError): LodyError => {
    const bounded = truncateUtf8(error.message, maxBytesPerText);
    omittedBytes += bounded.omittedBytes;
    if (error.detail === undefined) return { ...error, message: bounded.value };
    const boundedDetail = truncateUtf8(error.detail, maxBytesPerText);
    omittedBytes += boundedDetail.omittedBytes;
    return { ...error, message: bounded.value, detail: boundedDetail.value };
  };
  const boundResult = (result: { items: LodyOperationItemResult[] }) => ({
    items: result.items.map((item): LodyOperationItemResult => {
      const boundedLabel = item.label ? truncateUtf8(item.label, maxBytesPerText) : undefined;
      if (boundedLabel) omittedBytes += boundedLabel.omittedBytes;
      const label = boundedLabel?.value;
      if (item.status === 'failed') {
        return {
          ...item,
          ...(label !== undefined ? { label } : {}),
          error: boundError(item.error),
        };
      }
      if (item.status === 'succeeded' && item.output) {
        const rebounded = reboundOutputPreview(item.output, maxBytesPerText, {
          sessionId: item.target.sessionId,
          turnId: item.assistantTurnId,
        });
        if (rebounded) {
          omittedBytes +=
            Buffer.byteLength(item.output.text, 'utf8') - Buffer.byteLength(rebounded.text, 'utf8');
          return { ...item, ...(label !== undefined ? { label } : {}), output: rebounded };
        }
        const boundedOutput = truncateUtf8(item.output.text, maxBytesPerText);
        omittedBytes += boundedOutput.omittedBytes;
        const outputOmittedBytes = (item.output.omittedBytes ?? 0) + boundedOutput.omittedBytes;
        return {
          ...item,
          ...(label !== undefined ? { label } : {}),
          output: {
            text: boundedOutput.value,
            ...(item.output.attachments?.length ? { attachments: item.output.attachments } : {}),
            ...(outputOmittedBytes > 0
              ? { truncated: true as const, omittedBytes: outputOmittedBytes }
              : {}),
          },
        };
      }
      return { ...item, ...(label !== undefined ? { label } : {}) };
    }),
  });
  let bounded: LodyOperationCompletion;
  if (completion.type === 'result') {
    bounded = { type: 'result', value: boundResult(completion.value) };
  } else if (completion.type === 'error') {
    bounded = { type: 'error', error: boundError(completion.error) };
  } else {
    bounded = {
      type: 'cancelled',
      ...(completion.partial ? { partial: boundResult(completion.partial) } : {}),
    };
  }
  return omittedBytes > 0 ? { ...bounded, truncation: { truncated: true, omittedBytes } } : bounded;
};

export const canonicalizeLodyCommand = (value: unknown): string => {
  const serialized = JSON.stringify(normalizeCanonicalValue(value));
  if (serialized === undefined) {
    throw new LodyOperationStoreError('REQUEST_TOO_LARGE', 'Command is not serializable.', false);
  }
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes > LODY_OPERATION_COMMAND_MAX_BYTES) {
    throw new LodyOperationStoreError(
      'REQUEST_TOO_LARGE',
      `Canonical Command exceeds ${LODY_OPERATION_COMMAND_MAX_BYTES} bytes.`,
      false
    );
  }
  return serialized;
};

export const fingerprintLodyCommand = (kind: LodyOperationKind, canonical: string): string =>
  createHash('sha256').update(kind).update('\0').update(canonical).digest('hex');

// machineId is deliberately required: an env-derived default here once made the
// daemon-hosted HTTP MCP transport (whose process has no LODY_MCP_MACHINE_ID)
// silently fall back to a 'local'-keyed store that no coordinator reconciles,
// so accepted Operations were never finalized or delivered. Callers must pass
// the machine id they authenticated (session context, coordinator options).
export const getLodyOperationStorePath = (machineId: string, homeDir = os.homedir()): string => {
  const machineKey = createHash('sha256').update(machineId).digest('hex').slice(0, 24);
  return path.join(
    getLodyDataDir(undefined, homeDir),
    'orchestration',
    machineKey,
    'operations.sqlite3'
  );
};

export type AcceptOperationInput = Omit<
  StoredLodyOperation,
  'fingerprint' | 'state' | 'completion' | 'finishedAt'
>;

export type AcceptOperationOptions = {
  materializationClaimToken?: string;
  /**
   * Request identity for retry matching when the stored command embeds text read at
   * acceptance (quoted messages). Defaults to the canonical command itself.
   */
  fingerprintCommand?: unknown;
};

export type CoordinatorReadCursorRow = {
  targetSessionId: string;
  latestUserMsgId?: string;
  lastMessageAt: number;
  statusSignature: string;
  prSignature: string;
  updatedAt: number;
};

export type CoordinatorReadCursorInput = {
  targetSessionId: string;
  latestUserMsgId?: string;
  lastMessageAt: number;
  statusSignature: string;
  prSignature: string;
};

export type CoordinatorCursorStorePort = {
  readCoordinatorTurnDelta(coordinatorSessionId: SessionId, userTurnId: string): string | undefined;
  readCoordinatorCursors(coordinatorSessionId: SessionId): Map<string, CoordinatorReadCursorRow>;
  commitCoordinatorTurnDelta(args: {
    coordinatorSessionId: SessionId;
    userTurnId: string;
    deltaText: string;
    cursors: readonly CoordinatorReadCursorInput[];
    removedTargetIds?: readonly string[];
  }): void;
};

export class LodyOperationStore {
  private readonly db: Database.Database;
  private readonly connection: OrchestrationConnection;
  private ownsConnection: boolean;
  readonly inbox: InboxSqlite;

  /**
   * `maintenance: false` skips the open-time repair/cleanup write transactions.
   * Non-owner processes (MCP subprocesses) open with it so that opening the
   * shared machine-level store is not itself a write-lock contender; the
   * daemon-side coordinator keeps the default and owns maintenance.
   */
  constructor(
    dbPath: string,
    private readonly now: () => number = Date.now,
    options: { maintenance?: boolean; connection?: OrchestrationConnection } = {}
  ) {
    this.ownsConnection = !options.connection;
    this.connection =
      options.connection ??
      new OrchestrationConnection(
        dbPath === ':memory:' ? { kind: 'memory' } : { kind: 'disk', path: dbPath }
      );
    this.db = this.connection.raw;
    try {
      this.migrate();
      InboxSqlite.migrate(this.db);
      this.inbox = new InboxSqlite(
        this.db,
        () => new Date(this.now()).toISOString(),
        this.connection
      );
      if (options.maintenance !== false) this.cleanupExpired(false);
    } catch (cause) {
      if (this.ownsConnection) this.connection.close();
      throw cause;
    }
  }

  private transaction<A>(body: () => A) {
    return { immediate: () => this.connection.withImmediate(body as () => never) as A };
  }

  /** Platform composition transfers the sole close authority into a scoped Database Layer. */
  takeConnectionOwnership(): OrchestrationConnection {
    if (!this.ownsConnection) throw new Error('Database ownership already transferred');
    this.ownsConnection = false;
    return this.connection;
  }

  close(): void {
    if (this.ownsConnection) this.connection.close();
  }

  accept(
    input: AcceptOperationInput,
    options: AcceptOperationOptions = {}
  ): { created: boolean; operation: StoredLodyOperation; claimedItemIndexes: number[] } {
    LodyOperationIdSchema.parse(input.operationId);
    const canonical = canonicalizeLodyCommand(input.canonicalCommand);
    const fingerprint = fingerprintLodyCommand(
      input.kind,
      options.fingerprintCommand === undefined
        ? canonical
        : canonicalizeLodyCommand(options.fingerprintCommand)
    );
    const frozenConfig = FrozenConfigSchema.parse(input.frozenContinuationConfig);
    const items = z.array(OperationItemSchema).parse(input.items);
    const targetAttachments = input.targetInputAttachments
      ? z.array(SessionInputAttachmentsSchema).max(20).parse(input.targetInputAttachments)
      : undefined;
    if (targetAttachments && targetAttachments.length !== items.length)
      throw new Error('Target attachments must match Operation items.');
    const targetRoles = input.targetRoleSnapshots
      ? z.array(AgentRoleSnapshotSchema.nullable()).max(20).parse(input.targetRoleSnapshots)
      : undefined;
    if (targetRoles && targetRoles.length !== items.length)
      throw new Error('Target Role snapshots must match Operation items.');
    const author = input.author ? AgentMessageAuthorSchema.parse(input.author) : undefined;
    if (
      author &&
      (author.sessionId !== input.requesterSessionId || author.turnId !== frozenConfig.sourceTurnId)
    ) {
      throw new Error('Operation author does not match its source turn.');
    }
    const transaction = this.transaction(
      (): { created: boolean; operation: StoredLodyOperation; claimedItemIndexes: number[] } => {
        const existing = this.getStored(input.requesterSessionId, input.operationId);
        if (existing)
          return {
            created: false,
            operation: this.assertMatching(
              existing,
              input.kind,
              fingerprint,
              input.requesterUserId,
              frozenConfig.sourceTurnId
            ),
            claimedItemIndexes: [],
          };
        this.assertOperationIdNotRetired(input.requesterSessionId, input.operationId);
        const duplicate = this.findActiveDuplicateCreate(
          input.requesterSessionId,
          input.kind,
          fingerprint,
          input.requesterUserId,
          frozenConfig.sourceTurnId
        );
        if (duplicate) return { created: false, operation: duplicate, claimedItemIndexes: [] };
        const inserted = this.db
          .prepare(
            `INSERT OR IGNORE INTO operations (
            workspace_id, owner_machine_id, requester_session_id, requester_user_id,
            operation_id, kind, fingerprint, canonical_command_json, frozen_config_json,
            initiator_chain_depth, created_at, deadline_at, state, items_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`
          )
          .run(
            input.workspaceId,
            input.ownerMachineId,
            input.requesterSessionId,
            input.requesterUserId,
            input.operationId,
            input.kind,
            fingerprint,
            canonical,
            JSON.stringify(frozenConfig),
            input.initiatorChainDepth,
            input.createdAt,
            input.deadlineAt,
            JSON.stringify(items)
          );
        if (inserted.changes === 1 && (author || targetRoles)) {
          this.db
            .prepare(
              `INSERT INTO operation_authors (requester_session_id, operation_id, author_json, target_roles_json) VALUES (?, ?, ?, ?)`
            )
            .run(
              input.requesterSessionId,
              input.operationId,
              author ? JSON.stringify(author) : null,
              targetRoles ? JSON.stringify(targetRoles) : null
            );
        }
        if (inserted.changes === 1 && targetAttachments) {
          this.db
            .prepare(
              'INSERT INTO operation_inputs (requester_session_id, operation_id, attachments_json) VALUES (?, ?, ?)'
            )
            .run(input.requesterSessionId, input.operationId, JSON.stringify(targetAttachments));
        }
        const operation = this.getStored(input.requesterSessionId, input.operationId);
        if (!operation) throw new Error('Accepted Operation was not readable after insert.');
        const claimedItemIndexes: number[] = [];
        if (inserted.changes === 1 && options.materializationClaimToken) {
          for (const [index, item] of operation.items.entries()) {
            if (item.status !== 'active' || item.inputDurable) continue;
            this.db
              .prepare(
                `INSERT INTO operation_item_materializations (
                   requester_session_id, operation_id, item_index, claim_token, claimed_at_ms
                 ) VALUES (?, ?, ?, ?, ?)`
              )
              .run(
                input.requesterSessionId,
                input.operationId,
                index,
                options.materializationClaimToken,
                this.now()
              );
            claimedItemIndexes.push(index);
          }
        }
        return {
          created: inserted.changes === 1,
          operation: this.assertMatching(
            operation,
            input.kind,
            fingerprint,
            input.requesterUserId,
            frozenConfig.sourceTurnId
          ),
          claimedItemIndexes,
        };
      }
    );
    // All writing transactions run BEGIN IMMEDIATE: a deferred transaction that
    // reads first and upgrades to a write can fail with SQLITE_BUSY_SNAPSHOT,
    // which busy_timeout cannot wait out. Taking the write lock up front turns
    // that into an ordinary BUSY wait.
    const accepted = transaction.immediate();
    this.cleanupExpired(false);
    return accepted;
  }

  get(requesterSessionId: SessionId, operationId: string): StoredLodyOperation {
    this.cleanupExpired(false);
    const operation = this.getStored(requesterSessionId, operationId);
    if (!operation) {
      throw new LodyOperationStoreError(
        'OPERATION_NOT_FOUND',
        `Operation not found: ${operationId}`,
        false
      );
    }
    return operation;
  }

  findMatchingRetry(
    requesterSessionId: SessionId,
    operationId: string,
    kind: LodyOperationKind,
    canonicalCommand: unknown,
    requesterUserId: string,
    sourceTurnId?: string
  ): StoredLodyOperation | undefined {
    const existing = this.getStored(requesterSessionId, operationId);
    const fingerprint = fingerprintLodyCommand(kind, canonicalizeLodyCommand(canonicalCommand));
    if (!existing) {
      this.assertOperationIdNotRetired(requesterSessionId, operationId);
      return this.findActiveDuplicateCreate(
        requesterSessionId,
        kind,
        fingerprint,
        requesterUserId,
        sourceTurnId
      );
    }
    return this.assertMatching(existing, kind, fingerprint, requesterUserId, sourceTurnId);
  }

  listActive(workspaceId: WorkspaceId, ownerMachineId: MachineId): StoredLodyOperation[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM operations
         WHERE workspace_id = ? AND owner_machine_id = ? AND state = 'active'
         ORDER BY created_at ASC, requester_session_id ASC, operation_id ASC`
      )
      .all(workspaceId, ownerMachineId);
    return rows.map((row) => this.decodeOperation(row));
  }

  listForRequester(
    scope: { workspaceId: WorkspaceId; requesterSessionId: SessionId; requesterUserId: string },
    input: OperationListQuery = {}
  ) {
    const query = OperationListQuerySchema.parse(input);
    const cursor = discoveryCursor(
      { limit: query.limit, cursor: query.cursor },
      JSON.stringify([
        'operations',
        scope.workspaceId,
        scope.requesterSessionId,
        scope.requesterUserId,
        query.state ?? null,
      ])
    );
    const rows = this.db
      .prepare(`SELECT * FROM operations WHERE workspace_id = ? AND requester_session_id = ?
      AND requester_user_id = ? AND (? IS NULL OR state = ?) AND (? IS NULL OR operation_id > ?)
      ORDER BY operation_id ASC LIMIT ?`)
      .all(
        scope.workspaceId,
        scope.requesterSessionId,
        scope.requesterUserId,
        query.state ?? null,
        query.state ?? null,
        cursor.after ?? null,
        cursor.after ?? null,
        cursor.limit + 1
      );
    const operations = rows.slice(0, cursor.limit).map((row) => this.decodeOperation(row));
    const last = operations.at(-1);
    const hasMore = rows.length > cursor.limit;
    return {
      ok: true as const,
      items: operations.map((operation) => ({
        operationId: operation.operationId,
        kind: operation.kind,
        state: operation.state,
        createdAt: operation.createdAt,
        deadlineAt: operation.deadlineAt,
        itemCount: operation.items.length,
      })),
      hasMore,
      ...(hasMore && last ? { nextCursor: cursor.encode(last.operationId) } : {}),
    };
  }

  /** Read the entire fixed membership, never just the Agent's bounded preview. */
  notificationOriginsForBatch(batch: InboxBatch): string[] {
    return this.db
      .prepare(`SELECT DISTINCT origin.value AS origin
      FROM inbox_members m JOIN inbox_results r USING(sequence)
      JOIN operations o ON o.requester_session_id=r.session_id AND o.operation_id=r.operation_id,
        json_each(o.frozen_config_json, '$.notificationOriginTurnIds') origin
      WHERE m.batch_id=? AND o.workspace_id=? AND o.requester_session_id=? AND o.requester_user_id=?`)
      .all(batch.batchId, batch.workspaceId, batch.sessionId, batch.userId)
      .map((row) => (row as { origin: string }).origin);
  }

  /** Pending Operations and unconsumed results are the existing completion authority. */
  pendingNotificationOrigins(scope: InboxScope, origins: readonly string[]): Set<string> {
    if (!origins.length) return new Set();
    return new Set(
      this.db
        .prepare(`SELECT DISTINCT origin.value AS origin
      FROM operations o, json_each(o.frozen_config_json, '$.notificationOriginTurnIds') origin
      WHERE o.workspace_id=? AND o.requester_session_id=? AND o.requester_user_id=?
        AND origin.value IN (SELECT value FROM json_each(?))
        AND (o.state='active' OR EXISTS (
          SELECT 1 FROM inbox_results r WHERE r.session_id=o.requester_session_id
            AND r.operation_id=o.operation_id AND r.consumed=0))`)
        .all(scope.workspaceId, scope.sessionId, scope.userId, JSON.stringify(origins))
        .map((row) => (row as { origin: string }).origin)
    );
  }

  hasPendingWorkForRequester(workspaceId: WorkspaceId, requesterSessionId: SessionId): boolean {
    return (
      !!this.db
        .prepare(
          `SELECT 1 FROM operations WHERE workspace_id=? AND requester_session_id=? AND state='active'
      LIMIT 1`
        )
        .get(workspaceId, requesterSessionId) ||
      this.hasTurnWorkForRequester(workspaceId, requesterSessionId)
    );
  }

  /** Inbox work that occupies the requester's own Turns; running delegated Operations do not. */
  hasTurnWorkForRequester(workspaceId: WorkspaceId, requesterSessionId: SessionId): boolean {
    return this.inbox.hasRunnableWork(workspaceId, requesterSessionId);
  }

  // Absence of a settlement is the durable obligation, including for Operations
  // created before this table existed. Inbox consumption does not discharge it.
  listPendingProgress(workspaceId: WorkspaceId, ownerMachineId: MachineId): StoredLodyOperation[] {
    return this.db
      .prepare(
        `SELECT operations.* FROM operations
      WHERE workspace_id = ? AND owner_machine_id = ? AND state = 'finished'
        AND kind IN ('session_create', 'session_create_many', 'session_chat', 'session_chat_many')
        AND NOT EXISTS (SELECT 1 FROM operation_progress_settlements p
          WHERE p.requester_session_id = operations.requester_session_id
            AND p.operation_id = operations.operation_id)
      ORDER BY created_at, requester_session_id, operation_id`
      )
      .all(workspaceId, ownerMachineId)
      .map((row) => this.decodeOperation(row));
  }

  settleProgress(requesterSessionId: SessionId, operationId: string): void {
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO operation_progress_settlements
        (requester_session_id, operation_id)
        SELECT requester_session_id, operation_id FROM operations
        WHERE requester_session_id = ? AND operation_id = ? AND state = 'finished'
          AND kind IN ('session_create', 'session_create_many', 'session_chat', 'session_chat_many')`
        )
        .run(requesterSessionId, operationId);
    }).immediate();
  }

  updateItems(
    requesterSessionId: SessionId,
    operationId: string,
    items: LodyOperationItemResult[]
  ): StoredLodyOperation {
    z.array(OperationItemSchema).parse(items);
    return this.transaction(() => {
      const current = this.get(requesterSessionId, operationId);
      if (current.state !== 'active') return current;
      const merged = items.map((item, index) => {
        const existing = current.items[index];
        if (
          item.status === 'active' &&
          !item.inputDurable &&
          existing?.status === 'active' &&
          existing.inputDurable
        ) {
          return { ...item, inputDurable: true };
        }
        return item;
      });
      this.db
        .prepare(
          `UPDATE operations SET items_json = ?
           WHERE requester_session_id = ? AND operation_id = ? AND state = 'active'`
        )
        .run(JSON.stringify(merged), requesterSessionId, operationId);
      return this.get(requesterSessionId, operationId);
    }).immediate();
  }

  releaseItemMaterializationClaim(
    requesterSessionId: SessionId,
    operationId: string,
    itemIndex: number,
    claimToken: string
  ): void {
    this.transaction(() => {
      this.db
        .prepare(
          `DELETE FROM operation_item_materializations
           WHERE requester_session_id = ? AND operation_id = ? AND item_index = ? AND claim_token = ?`
        )
        .run(requesterSessionId, operationId, itemIndex, claimToken);
    }).immediate();
  }

  claimItemMaterialization(
    requesterSessionId: SessionId,
    operationId: string,
    itemIndex: number,
    claimToken: string,
    claimDurationMs = MATERIALIZATION_CLAIM_MS
  ): { claimed: boolean; retryAtMs?: number } {
    return this.transaction(() => {
      const operation = this.get(requesterSessionId, operationId);
      const item = operation.items[itemIndex];
      if (!item || item.status !== 'active' || item.inputDurable) return { claimed: false };
      const row = this.db
        .prepare(
          `SELECT claim_token, claimed_at_ms FROM operation_item_materializations
           WHERE requester_session_id = ? AND operation_id = ? AND item_index = ?`
        )
        .get(requesterSessionId, operationId, itemIndex) as
        | { claim_token: string; claimed_at_ms: number }
        | undefined;
      const nowMs = this.now();
      if (row && row.claim_token !== claimToken && row.claimed_at_ms + claimDurationMs > nowMs) {
        return { claimed: false, retryAtMs: row.claimed_at_ms + claimDurationMs };
      }
      this.db
        .prepare(
          `INSERT INTO operation_item_materializations (
             requester_session_id, operation_id, item_index, claim_token, claimed_at_ms
           ) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(requester_session_id, operation_id, item_index)
           DO UPDATE SET claim_token = excluded.claim_token, claimed_at_ms = excluded.claimed_at_ms`
        )
        .run(requesterSessionId, operationId, itemIndex, claimToken, nowMs);
      return { claimed: true };
    }).immediate();
  }

  markItemInputDurable(
    requesterSessionId: SessionId,
    operationId: string,
    itemIndex: number,
    claimToken?: string
  ): StoredLodyOperation {
    return this.transaction(() => {
      const operation = this.get(requesterSessionId, operationId);
      const item = operation.items[itemIndex];
      if (!item || item.status !== 'active' || item.inputDurable) return operation;
      if (claimToken) {
        const claim = this.db
          .prepare(
            `SELECT claim_token FROM operation_item_materializations
             WHERE requester_session_id = ? AND operation_id = ? AND item_index = ?`
          )
          .get(requesterSessionId, operationId, itemIndex) as { claim_token: string } | undefined;
        if (claim?.claim_token !== claimToken) return operation;
      }
      const items = operation.items.map((candidate, index) =>
        index === itemIndex && candidate.status === 'active'
          ? { ...candidate, inputDurable: true }
          : candidate
      );
      this.db
        .prepare(
          `UPDATE operations SET items_json = ?
           WHERE requester_session_id = ? AND operation_id = ? AND state = 'active'`
        )
        .run(JSON.stringify(items), requesterSessionId, operationId);
      this.db
        .prepare(
          `DELETE FROM operation_item_materializations
           WHERE requester_session_id = ? AND operation_id = ? AND item_index = ?`
        )
        .run(requesterSessionId, operationId, itemIndex);
      return this.get(requesterSessionId, operationId);
    }).immediate();
  }

  finish(
    requesterSessionId: SessionId,
    operationId: string,
    completion: LodyOperationCompletion,
    finishedAt = new Date(this.now()).toISOString()
  ): StoredLodyOperation {
    const bounded = this.assertCompletionBound(completion);
    const transaction = this.transaction(() => {
      const current = this.getStored(requesterSessionId, operationId);
      if (!current) {
        throw new LodyOperationStoreError(
          'OPERATION_NOT_FOUND',
          `Operation not found: ${operationId}`,
          false
        );
      }
      const stopped =
        current.state === 'active' && bounded.type === 'result'
          ? bounded.value.items.flatMap((item) =>
              item.target &&
              this.inbox.inputCancellationReason(
                current.workspaceId,
                item.target.sessionId,
                item.target.userTurnId
              ) === 'user_stop'
                ? [item.target]
                : []
            )
          : [];
      const terminal = this.assertCompletionBound(cancelManuallyStoppedTargets(bounded, stopped));
      const durableCompletion = current.state === 'finished' ? current.completion : terminal;
      if (stopped.length) {
        const items = cancelManuallyStoppedTargets(
          { type: 'result', value: { items: current.items } },
          stopped
        );
        if (items.type === 'result')
          this.db
            .prepare(
              "UPDATE operations SET items_json=? WHERE requester_session_id=? AND operation_id=? AND state='active'"
            )
            .run(JSON.stringify(items.value.items), requesterSessionId, operationId);
      }

      if (!durableCompletion) throw new Error('Finished Operation is missing its completion.');
      if (current.state === 'active') {
        this.db
          .prepare(
            `UPDATE operations
             SET state = 'finished', completion_json = ?, finished_at = ?
             WHERE requester_session_id = ? AND operation_id = ? AND state = 'active'`
          )
          .run(JSON.stringify(terminal), finishedAt, requesterSessionId, operationId);
      }
      this.inbox.indexCompletion({
        ...current,
        state: 'finished',
        completion: durableCompletion,
        finishedAt: current.finishedAt ?? finishedAt,
      });
      const updated = this.getStored(requesterSessionId, operationId);
      if (!updated) {
        throw new Error('Finished Operation disappeared during transaction.');
      }
      return updated;
    });
    return transaction.immediate();
  }

  cancel(
    requesterSessionId: SessionId,
    operationId: string
  ): { operation: StoredLodyOperation; didCancel: boolean } {
    const transaction = this.transaction(() => {
      const current = this.get(requesterSessionId, operationId);
      if (current.state === 'finished') {
        return { operation: current, didCancel: false };
      }
      const partial = { items: current.items };
      return {
        operation: this.finish(requesterSessionId, operationId, {
          type: 'cancelled',
          ...(partial.items.length > 0 ? { partial } : {}),
        }),
        didCancel: true,
      };
    });
    return transaction.immediate();
  }

  deleteRequesterSession(requesterSessionId: SessionId): void {
    this.transaction(() => {
      this.inbox.deleteSession(requesterSessionId);
      this.db
        .prepare('DELETE FROM operations WHERE requester_session_id = ?')
        .run(requesterSessionId);
      this.db
        .prepare(
          'DELETE FROM coordinator_read_cursors WHERE coordinator_session_id = ? OR target_session_id = ?'
        )
        .run(requesterSessionId, requesterSessionId);
      this.db
        .prepare(
          'DELETE FROM coordinator_child_watermarks WHERE coordinator_session_id = ? OR target_session_id = ?'
        )
        .run(requesterSessionId, requesterSessionId);
      this.db
        .prepare('DELETE FROM coordinator_turn_deltas WHERE coordinator_session_id = ?')
        .run(requesterSessionId);
    }).immediate();
  }

  readCoordinatorChildWatermarks(coordinatorSessionId: SessionId): Map<string, string> {
    const rows = this.db
      .prepare(
        `SELECT target_session_id, settled_turn_id
         FROM coordinator_child_watermarks
         WHERE coordinator_session_id = ?`
      )
      .all(coordinatorSessionId) as Array<{
      target_session_id: string;
      settled_turn_id: string;
    }>;
    const out = new Map<string, string>();
    for (const row of rows) {
      out.set(row.target_session_id, row.settled_turn_id);
    }
    return out;
  }

  inspectCoordinatorTarget(
    coordinatorSessionId: SessionId,
    targetSessionId: SessionId,
    settledTurnId: string
  ): {
    active: boolean;
    covered: boolean;
    sourceTurnId?: string;
    inputConfig?: SessionTurnInputConfig;
  } {
    const rows = this.db
      .prepare(
        `SELECT state, items_json, frozen_config_json
         FROM operations
         WHERE requester_session_id = ? AND items_json LIKE ?
         ORDER BY created_at DESC`
      )
      .all(coordinatorSessionId, `%"sessionId":${JSON.stringify(targetSessionId)}%`) as Array<{
      state: 'active' | 'finished';
      items_json: string;
      frozen_config_json: string;
    }>;
    let active = false;
    let covered = false;
    let sourceTurnId: string | undefined;
    let inputConfig: SessionTurnInputConfig | undefined;
    const expectedAssistantId = `assistant:${settledTurnId}`;
    for (const row of rows) {
      let items: Array<Record<string, unknown>> = [];
      try {
        const parsed = JSON.parse(row.items_json);
        if (Array.isArray(parsed)) items = parsed as Array<Record<string, unknown>>;
      } catch {
        items = [];
      }
      const matchingItems = items.filter((item) => {
        const target = item.target;
        return (
          target !== null &&
          typeof target === 'object' &&
          (target as { sessionId?: unknown }).sessionId === targetSessionId
        );
      });
      if (matchingItems.length === 0) continue;
      if (row.state === 'active') active = true;
      for (const item of matchingItems) {
        const target = item.target as { userTurnId?: unknown };
        if (target.userTurnId === settledTurnId || item.assistantTurnId === expectedAssistantId) {
          covered = true;
        }
      }
      if (!sourceTurnId || !inputConfig) {
        try {
          const frozen = JSON.parse(row.frozen_config_json) as {
            sourceTurnId?: unknown;
            inputConfig?: SessionTurnInputConfig;
          };
          if (!sourceTurnId && typeof frozen.sourceTurnId === 'string' && frozen.sourceTurnId) {
            sourceTurnId = frozen.sourceTurnId;
          }
          if (!inputConfig && frozen.inputConfig && typeof frozen.inputConfig === 'object') {
            inputConfig = frozen.inputConfig;
          }
        } catch {}
      }
    }
    return {
      active,
      covered,
      ...(sourceTurnId ? { sourceTurnId } : {}),
      ...(inputConfig ? { inputConfig } : {}),
    };
  }

  recordCoordinatorDirectChildCompletion(args: {
    workspaceId: WorkspaceId;
    coordinatorSessionId: SessionId;
    userId: string;
    targetSessionId: SessionId;
    settledTurnId: string;
    sourceTurnId?: string;
    inputConfig?: SessionTurnInputConfig;
    completion?: LodyOperationCompletion;
    createdAt?: string;
    completedAt?: string;
  }): boolean {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    let inserted = false;
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO coordinator_child_watermarks (
             coordinator_session_id,
             target_session_id,
             settled_turn_id,
             updated_at
           ) VALUES (?, ?, ?, ?)
           ON CONFLICT(coordinator_session_id, target_session_id) DO UPDATE SET
             settled_turn_id = excluded.settled_turn_id,
             updated_at = excluded.updated_at`
        )
        .run(args.coordinatorSessionId, args.targetSessionId, args.settledTurnId, nowMs);
      if (args.completion && args.settledTurnId) {
        inserted = this.inbox.indexDirectCompletion({
          workspaceId: args.workspaceId,
          sessionId: args.coordinatorSessionId,
          userId: args.userId,
          operationId: buildDirectChildCompletionOperationId(
            args.targetSessionId,
            args.settledTurnId
          ),
          ...(args.sourceTurnId ? { sourceTurnId: args.sourceTurnId } : {}),
          createdAt: args.createdAt ?? nowIso,
          completedAt: args.completedAt ?? nowIso,
          completion: args.completion,
          ...(args.inputConfig ? { inputConfig: args.inputConfig } : {}),
        });
      }
    }).immediate();
    return inserted;
  }

  readCoordinatorTurnDelta(
    coordinatorSessionId: SessionId,
    userTurnId: string
  ): string | undefined {
    const row = this.db
      .prepare(
        'SELECT delta_text FROM coordinator_turn_deltas WHERE coordinator_session_id = ? AND user_turn_id = ?'
      )
      .get(coordinatorSessionId, userTurnId) as { delta_text: string } | undefined;
    return row?.delta_text;
  }

  readCoordinatorCursors(coordinatorSessionId: SessionId): Map<string, CoordinatorReadCursorRow> {
    const rows = this.db
      .prepare(
        `SELECT target_session_id, latest_user_msg_id, last_message_at, status_signature, pr_signature, updated_at
         FROM coordinator_read_cursors
         WHERE coordinator_session_id = ?`
      )
      .all(coordinatorSessionId) as Array<{
      target_session_id: string;
      latest_user_msg_id: string | null;
      last_message_at: number;
      status_signature: string;
      pr_signature: string;
      updated_at: number;
    }>;
    const out = new Map<string, CoordinatorReadCursorRow>();
    for (const row of rows) {
      out.set(row.target_session_id, {
        targetSessionId: row.target_session_id,
        ...(row.latest_user_msg_id ? { latestUserMsgId: row.latest_user_msg_id } : {}),
        lastMessageAt: row.last_message_at,
        statusSignature: row.status_signature,
        prSignature: row.pr_signature,
        updatedAt: row.updated_at,
      });
    }
    return out;
  }

  commitCoordinatorTurnDelta(args: {
    coordinatorSessionId: SessionId;
    userTurnId: string;
    deltaText: string;
    cursors: readonly CoordinatorReadCursorInput[];
    removedTargetIds?: readonly string[];
  }): void {
    const nowMs = this.now();
    this.transaction(() => {
      if (args.removedTargetIds && args.removedTargetIds.length > 0) {
        const deleteStmt = this.db.prepare(
          'DELETE FROM coordinator_read_cursors WHERE coordinator_session_id = ? AND target_session_id = ?'
        );
        for (const targetId of args.removedTargetIds) {
          deleteStmt.run(args.coordinatorSessionId, targetId);
        }
      }
      if (args.cursors.length > 0) {
        const upsertStmt = this.db.prepare(
          `INSERT INTO coordinator_read_cursors (
             coordinator_session_id,
             target_session_id,
             latest_user_msg_id,
             last_message_at,
             status_signature,
             pr_signature,
             updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(coordinator_session_id, target_session_id) DO UPDATE SET
             latest_user_msg_id = excluded.latest_user_msg_id,
             last_message_at = excluded.last_message_at,
             status_signature = excluded.status_signature,
             pr_signature = excluded.pr_signature,
             updated_at = excluded.updated_at`
        );
        for (const cursor of args.cursors) {
          upsertStmt.run(
            args.coordinatorSessionId,
            cursor.targetSessionId,
            cursor.latestUserMsgId ?? null,
            cursor.lastMessageAt,
            cursor.statusSignature,
            cursor.prSignature,
            nowMs
          );
        }
      }
      this.db
        .prepare(
          `INSERT INTO coordinator_turn_deltas (
             coordinator_session_id,
             user_turn_id,
             delta_text,
             updated_at
           ) VALUES (?, ?, ?, ?)
           ON CONFLICT(coordinator_session_id) DO UPDATE SET
             user_turn_id = excluded.user_turn_id,
             delta_text = excluded.delta_text,
             updated_at = excluded.updated_at`
        )
        .run(args.coordinatorSessionId, args.userTurnId, args.deltaText, nowMs);
    }).immediate();
  }

  readCoordinatorStoreDiagnostics(coordinatorSessionId: SessionId): {
    cursors: CoordinatorReadCursorRow[];
    lastTurnDelta?: { userTurnId: string; deltaText: string; updatedAt: number };
    operations: Array<{
      operationId: string;
      kind: string;
      state: 'active' | 'finished';
      createdAt: string;
      finishedAt?: string;
      targets: Array<{ sessionId?: string; status: string }>;
    }>;
  } {
    const cursors = [...this.readCoordinatorCursors(coordinatorSessionId).values()].sort(
      (a, b) =>
        b.lastMessageAt - a.lastMessageAt || a.targetSessionId.localeCompare(b.targetSessionId)
    );
    const deltaRow = this.db
      .prepare(
        'SELECT user_turn_id, delta_text, updated_at FROM coordinator_turn_deltas WHERE coordinator_session_id = ?'
      )
      .get(coordinatorSessionId) as
      | { user_turn_id: string; delta_text: string; updated_at: number }
      | undefined;
    const opRows = this.db
      .prepare(
        `SELECT operation_id, kind, state, created_at, finished_at, items_json
         FROM operations
         WHERE requester_session_id = ?
         ORDER BY created_at DESC, operation_id DESC
         LIMIT 20`
      )
      .all(coordinatorSessionId) as Array<{
      operation_id: string;
      kind: string;
      state: 'active' | 'finished';
      created_at: string;
      finished_at: string | null;
      items_json: string;
    }>;
    const operations = opRows.map((row) => {
      let parsedItems: Array<Record<string, unknown>> = [];
      try {
        const decoded = JSON.parse(row.items_json);
        if (Array.isArray(decoded)) parsedItems = decoded as Array<Record<string, unknown>>;
      } catch {
        parsedItems = [];
      }
      const targets = parsedItems.map((item) => {
        const target =
          item.target && typeof item.target === 'object'
            ? (item.target as Record<string, unknown>)
            : undefined;
        const sid =
          typeof target?.sessionId === 'string'
            ? target.sessionId
            : typeof item.sessionId === 'string'
              ? item.sessionId
              : undefined;
        return {
          ...(sid ? { sessionId: sid } : {}),
          status: typeof item.status === 'string' ? item.status : 'unknown',
        };
      });
      return {
        operationId: row.operation_id,
        kind: row.kind,
        state: row.state,
        createdAt: row.created_at,
        ...(row.finished_at ? { finishedAt: row.finished_at } : {}),
        targets,
      };
    });
    return {
      cursors,
      ...(deltaRow
        ? {
            lastTurnDelta: {
              userTurnId: deltaRow.user_turn_id,
              deltaText: deltaRow.delta_text,
              updatedAt: deltaRow.updated_at,
            },
          }
        : {}),
      operations,
    };
  }

  snapshot(operation: StoredLodyOperation): LodyOperationSnapshot {
    const chainBudget = describeLodyChainBudget(operation.initiatorChainDepth);
    if (operation.state === 'finished') {
      if (!operation.completion || !operation.finishedAt) {
        throw new Error('Finished Operation is missing completion fields.');
      }
      return {
        id: operation.operationId,
        kind: operation.kind,
        state: 'finished',
        createdAt: operation.createdAt,
        deadlineAt: operation.deadlineAt,
        finishedAt: operation.finishedAt,
        completion: operation.completion,
        ...(chainBudget ? { chainBudget } : {}),
      };
    }
    const totalItems = operation.items.length;
    const terminalItems = operation.items.filter((item) => item.status !== 'active').length;
    return {
      id: operation.operationId,
      kind: operation.kind,
      state: 'active',
      createdAt: operation.createdAt,
      deadlineAt: operation.deadlineAt,
      ...(totalItems > 1 ? { progress: { totalItems, terminalItems } } : {}),
      items: operation.items,
      ...(chainBudget ? { chainBudget } : {}),
    };
  }

  private getStored(
    requesterSessionId: SessionId,
    operationId: string
  ): StoredLodyOperation | undefined {
    const row = this.db
      .prepare('SELECT * FROM operations WHERE requester_session_id = ? AND operation_id = ?')
      .get(requesterSessionId, operationId);
    return row === undefined ? undefined : this.decodeOperation(row);
  }

  /**
   * An Agent that loses a slow create response, for example to a client tool
   * timeout, tends to retry under a fresh operationId while the first create
   * is still running. An identical single create from the same source Turn
   * that is still active is that retry, so it adopts the accepted Operation
   * instead of creating a second Session. Finished Operations never match:
   * creating the same work again after a result or failure stays possible.
   */
  private findActiveDuplicateCreate(
    requesterSessionId: SessionId,
    kind: LodyOperationKind,
    fingerprint: string,
    requesterUserId: string,
    sourceTurnId: string | undefined
  ): StoredLodyOperation | undefined {
    if (kind !== 'session_create' || !sourceTurnId) return undefined;
    const rows = this.db
      .prepare(
        `SELECT * FROM operations
         WHERE requester_session_id = ? AND kind = ? AND fingerprint = ?
           AND requester_user_id = ? AND state = 'active'
         ORDER BY created_at ASC, operation_id ASC`
      )
      .all(requesterSessionId, kind, fingerprint, requesterUserId);
    return rows
      .map((row) => this.decodeOperation(row))
      .find((operation) => operation.frozenContinuationConfig.sourceTurnId === sourceTurnId);
  }

  private assertOperationIdNotRetired(requesterSessionId: SessionId, operationId: string): void {
    const retired = this.db
      .prepare(
        'SELECT 1 FROM operation_retired_ids WHERE requester_session_id = ? AND operation_id = ?'
      )
      .get(requesterSessionId, operationId);
    if (retired !== undefined) {
      throw new LodyOperationStoreError(
        'OPERATION_ID_REUSED',
        `Operation id ${operationId} has already completed and its result has expired.`,
        false
      );
    }
  }

  private assertMatching(
    operation: StoredLodyOperation,
    kind: LodyOperationKind,
    fingerprint: string,
    requesterUserId: string,
    sourceTurnId?: string
  ): StoredLodyOperation {
    if (
      operation.kind !== kind ||
      operation.fingerprint !== fingerprint ||
      operation.requesterUserId !== requesterUserId ||
      operation.frozenContinuationConfig.sourceTurnId !== sourceTurnId
    ) {
      throw new LodyOperationStoreError(
        'OPERATION_ID_REUSED',
        `Operation id ${operation.operationId} is already bound to different input.`,
        false
      );
    }
    return operation;
  }

  private decodeOperation(row: unknown): StoredLodyOperation {
    const parsed = OperationRowSchema.parse(row);
    const command = parseJson(parsed.canonical_command_json, z.unknown(), 'canonical Command');
    const frozen = parseJson(
      parsed.frozen_config_json,
      FrozenConfigSchema,
      'frozen continuation configuration'
    ) as FrozenOperationContinuationConfig;
    const items = parseJson(
      parsed.items_json,
      z.array(OperationItemSchema),
      'Operation items'
    ) as LodyOperationItemResult[];
    const completion = parsed.completion_json
      ? (parseJson(
          parsed.completion_json,
          OperationCompletionSchema,
          'Operation completion'
        ) as LodyOperationCompletion)
      : undefined;
    const authorRow = this.db
      .prepare(
        'SELECT author_json, target_roles_json FROM operation_authors WHERE requester_session_id = ? AND operation_id = ?'
      )
      .get(parsed.requester_session_id, parsed.operation_id) as
      | { author_json: string | null; target_roles_json: string | null }
      | undefined;
    const author = authorRow?.author_json
      ? parseJson(authorRow.author_json, AgentMessageAuthorSchema, 'Operation author')
      : frozen.sourceTurnId
        ? buildAgentMessageAuthor({
            sessionId: parsed.requester_session_id,
            turnId: frozen.sourceTurnId,
          })
        : undefined;
    const inputRow = this.db
      .prepare(
        'SELECT attachments_json FROM operation_inputs WHERE requester_session_id = ? AND operation_id = ?'
      )
      .get(parsed.requester_session_id, parsed.operation_id) as
      | { attachments_json: string }
      | undefined;
    return {
      ...(inputRow
        ? {
            targetInputAttachments: parseJson(
              inputRow.attachments_json,
              z.array(SessionInputAttachmentsSchema).max(20),
              'target attachments'
            ) as NonNullable<StoredLodyOperation['targetInputAttachments']>,
          }
        : {}),
      ...(author ? { author } : {}),
      ...(authorRow?.target_roles_json
        ? {
            targetRoleSnapshots: parseJson(
              authorRow.target_roles_json,
              z.array(AgentRoleSnapshotSchema.nullable()),
              'target Role snapshots'
            ),
          }
        : {}),
      workspaceId: parsed.workspace_id as WorkspaceId,
      ownerMachineId: parsed.owner_machine_id as MachineId,
      requesterSessionId: parsed.requester_session_id as SessionId,
      requesterUserId: parsed.requester_user_id,
      operationId: parsed.operation_id,
      kind: parsed.kind,
      fingerprint: parsed.fingerprint,
      canonicalCommand: command,
      frozenContinuationConfig: frozen,
      initiatorChainDepth: parsed.initiator_chain_depth,
      createdAt: parsed.created_at,
      deadlineAt: parsed.deadline_at,
      state: parsed.state,
      items,
      ...(completion ? { completion } : {}),
      ...(parsed.finished_at ? { finishedAt: parsed.finished_at } : {}),
    };
  }

  private assertCompletionBound(completion: LodyOperationCompletion): LodyOperationCompletion {
    const parsed = OperationCompletionSchema.parse(completion) as LodyOperationCompletion;
    if (Buffer.byteLength(JSON.stringify(parsed), 'utf8') <= LODY_OPERATION_COMPLETION_MAX_BYTES) {
      return parsed;
    }
    let low = 0;
    let high = LODY_OPERATION_COMPLETION_MAX_BYTES;
    let best = boundCompletionFreeText(parsed, 0);
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const candidate = boundCompletionFreeText(parsed, middle);
      if (
        Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= LODY_OPERATION_COMPLETION_MAX_BYTES
      ) {
        best = candidate;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    if (Buffer.byteLength(JSON.stringify(best), 'utf8') > LODY_OPERATION_COMPLETION_MAX_BYTES) {
      throw new Error('Operation completion structural envelope exceeds the 64 KiB bound.');
    }
    return best;
  }

  private cleanupExpired(force: boolean): void {
    const nowMs = this.now();
    const prior = this.db
      .prepare(`SELECT value FROM orchestration_meta WHERE key = 'last_cleanup_at_ms'`)
      .get() as { value?: string } | undefined;
    const priorMs = Number(prior?.value ?? 0);
    if (!force && Number.isFinite(priorMs) && nowMs - priorMs < DAY_MS) {
      return;
    }
    const cutoff = new Date(nowMs - TERMINAL_RETENTION_MS).toISOString();
    this.transaction(() => {
      this.db
        .prepare(
          `DELETE FROM operations
           WHERE state = 'finished'
             AND (kind NOT IN ('session_create', 'session_create_many', 'session_chat', 'session_chat_many') OR EXISTS (
               SELECT 1 FROM operation_progress_settlements p
               WHERE p.requester_session_id = operations.requester_session_id
                 AND p.operation_id = operations.operation_id
             ))
             AND EXISTS (
               SELECT 1 FROM inbox_results r
               WHERE r.session_id=operations.requester_session_id
                 AND r.operation_id=operations.operation_id
                 AND r.consumed=1 AND r.consumed_at < ?
             )`
        )
        .run(cutoff);
      this.inbox.cleanupExpired();
      this.db
        .prepare(
          `INSERT INTO orchestration_meta (key, value) VALUES ('last_cleanup_at_ms', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`
        )
        .run(String(nowMs));
    }).immediate();
  }

  private migrate(): void {
    if (!this.isMigrationRequired()) return;

    this.transaction(() => {
      const tables = new Set(
        (
          this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {
            name: string;
          }[]
        ).map((r) => r.name)
      );
      const hasInbox = tables.has('inbox_sessions');
      const storedVersion = tables.has('orchestration_meta')
        ? (
            this.db
              .prepare("SELECT value FROM orchestration_meta WHERE key='schema_version'")
              .get() as { value: string } | undefined
          )?.value
        : undefined;
      const needsV2InboxCleanup =
        storedVersion !== '2' || tables.has('deliveries') || tables.has('delivery_execution_state');
      let sequence = 0;
      if (tables.has('sqlite_sequence')) {
        sequence =
          (
            this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name='deliveries'").get() as
              | { seq: number }
              | undefined
          )?.seq ?? 0;
      }
      // Released Operations and their duplicate guards remain authoritative.
      // Retire only the old per-result Delivery scheduler; never replay its backlog.
      this.db.exec(
        'DROP TRIGGER IF EXISTS inbox_results_insert; DROP TRIGGER IF EXISTS inbox_reject_legacy_submission; DROP TRIGGER IF EXISTS deliveries_insert_execution_state; DROP TABLE IF EXISTS delivery_execution_state; DROP TABLE IF EXISTS deliveries;'
      );
      this.db.exec(`
      CREATE TABLE IF NOT EXISTS operations (
        workspace_id TEXT NOT NULL,
        owner_machine_id TEXT NOT NULL,
        requester_session_id TEXT NOT NULL,
        requester_user_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        canonical_command_json TEXT NOT NULL,
        frozen_config_json TEXT NOT NULL,
        initiator_chain_depth INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        deadline_at TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('active', 'finished')),
        items_json TEXT NOT NULL,
        completion_json TEXT,
        finished_at TEXT,
        PRIMARY KEY (requester_session_id, operation_id)
      );

      CREATE INDEX IF NOT EXISTS operations_active_owner
      ON operations (workspace_id, owner_machine_id, state, deadline_at);

      CREATE TABLE IF NOT EXISTS operation_retired_ids (
        requester_session_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        PRIMARY KEY (requester_session_id, operation_id)
      );

      CREATE TRIGGER IF NOT EXISTS operations_retire_id
      BEFORE DELETE ON operations WHEN OLD.state = 'finished'
      BEGIN
        INSERT OR IGNORE INTO operation_retired_ids (requester_session_id, operation_id)
        VALUES (OLD.requester_session_id, OLD.operation_id);
      END;

      CREATE TRIGGER IF NOT EXISTS operations_reject_retired_id
      BEFORE INSERT ON operations
      WHEN EXISTS (
        SELECT 1 FROM operation_retired_ids
        WHERE requester_session_id = NEW.requester_session_id AND operation_id = NEW.operation_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'Operation id has already completed and expired.');
      END;

      CREATE TABLE IF NOT EXISTS operation_item_materializations (
        requester_session_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        item_index INTEGER NOT NULL,
        claim_token TEXT NOT NULL,
        claimed_at_ms INTEGER NOT NULL,
        PRIMARY KEY (requester_session_id, operation_id, item_index),
        FOREIGN KEY (requester_session_id, operation_id)
          REFERENCES operations (requester_session_id, operation_id)
          ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS operation_progress_settlements (
        requester_session_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        PRIMARY KEY (requester_session_id, operation_id),
        FOREIGN KEY (requester_session_id, operation_id)
          REFERENCES operations (requester_session_id, operation_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS operation_authors (
        requester_session_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        author_json TEXT,
        target_roles_json TEXT,
        PRIMARY KEY (requester_session_id, operation_id),
        FOREIGN KEY (requester_session_id, operation_id)
          REFERENCES operations(requester_session_id, operation_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS operation_inputs (
        requester_session_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        attachments_json TEXT NOT NULL,
        PRIMARY KEY (requester_session_id, operation_id),
        FOREIGN KEY (requester_session_id, operation_id)
          REFERENCES operations(requester_session_id, operation_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS orchestration_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS coordinator_read_cursors (
        coordinator_session_id TEXT NOT NULL,
        target_session_id TEXT NOT NULL,
        latest_user_msg_id TEXT,
        last_message_at INTEGER NOT NULL DEFAULT 0,
        status_signature TEXT NOT NULL DEFAULT '',
        pr_signature TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (coordinator_session_id, target_session_id)
      );
      CREATE TABLE IF NOT EXISTS coordinator_turn_deltas (
        coordinator_session_id TEXT PRIMARY KEY,
        user_turn_id TEXT NOT NULL,
        delta_text TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS coordinator_child_watermarks (
        coordinator_session_id TEXT NOT NULL,
        target_session_id TEXT NOT NULL,
        settled_turn_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (coordinator_session_id, target_session_id)
      );
    `);
      if (hasInbox) {
        if (needsV2InboxCleanup) {
          // Passive upgrade copies with no batch are legacy backlog, not new work.
          this.db.exec(`DELETE FROM inbox_results WHERE automatic_eligible=0
              AND NOT EXISTS(SELECT 1 FROM inbox_members m WHERE m.sequence=inbox_results.sequence);`);
        }
        sequence = Math.max(
          sequence,
          (
            this.db
              .prepare('SELECT COALESCE(MAX(sequence),0) AS value FROM inbox_results')
              .get() as { value: number }
          ).value
        );
      }
      const chatProgressBackfilled = this.db
        .prepare(
          "SELECT value FROM orchestration_meta WHERE key='chat_progress_settlements_backfilled'"
        )
        .get() as { value: string } | undefined;
      if (chatProgressBackfilled?.value !== '1') {
        this.db.exec(`
          INSERT OR IGNORE INTO operation_progress_settlements
            (requester_session_id, operation_id)
          SELECT requester_session_id, operation_id FROM operations
          WHERE state = 'finished'
            AND kind IN ('session_chat', 'session_chat_many');
        `);
        this.db
          .prepare(
            "INSERT INTO orchestration_meta VALUES('chat_progress_settlements_backfilled','1') ON CONFLICT(key) DO UPDATE SET value=excluded.value"
          )
          .run();
      }
      this.db
        .prepare(
          "INSERT INTO orchestration_meta VALUES('inbox_sequence',?) ON CONFLICT(key) DO UPDATE SET value=CAST(MAX(CAST(value AS INTEGER),CAST(excluded.value AS INTEGER)) AS TEXT)"
        )
        .run(String(sequence));
      this.db
        .prepare(
          "INSERT INTO orchestration_meta VALUES('schema_version','2') ON CONFLICT(key) DO UPDATE SET value=excluded.value"
        )
        .run();
    }).immediate();
  }

  private isMigrationRequired(): boolean {
    const requiredObjects = new Set([
      'table:operations',
      'index:operations_active_owner',
      'table:operation_retired_ids',
      'trigger:operations_retire_id',
      'trigger:operations_reject_retired_id',
      'table:operation_item_materializations',
      'table:operation_progress_settlements',
      'table:orchestration_meta',
      'table:operation_authors',
      'table:operation_inputs',
      'table:coordinator_read_cursors',
      'table:coordinator_turn_deltas',
      'table:coordinator_child_watermarks',
    ]);
    const existingObjects = this.db
      .prepare(
        `SELECT type, name FROM sqlite_master
         WHERE type IN ('table', 'index', 'trigger')`
      )
      .all() as Array<{ type: string; name: string }>;
    if (existingObjects.some(({ name }) => name === 'orchestration_meta')) {
      const storedVersion = this.db
        .prepare("SELECT value FROM orchestration_meta WHERE key='schema_version'")
        .get() as { value: string } | undefined;
      if (storedVersion && Number(storedVersion.value) > 2)
        throw new Error('INBOX_SCHEMA_UNSUPPORTED');
    }
    for (const { type, name } of existingObjects) {
      requiredObjects.delete(`${type}:${name}`);
    }
    if (requiredObjects.size > 0) return true;

    const version = this.db
      .prepare("SELECT value FROM orchestration_meta WHERE key='schema_version'")
      .get() as { value: string } | undefined;
    if (version && Number(version.value) > 2) throw new Error('INBOX_SCHEMA_UNSUPPORTED');
    const chatProgressBackfilled = this.db
      .prepare(
        "SELECT value FROM orchestration_meta WHERE key='chat_progress_settlements_backfilled'"
      )
      .get() as { value: string } | undefined;
    return (
      version?.value !== '2' ||
      chatProgressBackfilled?.value !== '1' ||
      existingObjects.some(
        ({ name }) => name === 'deliveries' || name === 'delivery_execution_state'
      )
    );
  }
}
