import {
  resolveSessionHistoryBackendKind,
  type MessageQueueItem,
  type SessionHistoryBackendKind,
  type SessionHistoryInput,
  type SessionMeta,
  type SessionQueuePromotionRecord,
  type SessionAcpRuntimeConfigPatch,
  type SessionSteerOperationRecord,
  type SessionPlanEntry,
  type SessionGoalMessage,
} from '@lody/shared';
import {
  readSessionHistory,
  readLatestTurn as readLatestHistoryTurn,
  type HistoryImportInput,
  type HistoryAction,
  type HistoryQueryRow,
  type ReplaceEditableTailInput,
  type SessionImportResult,
  type SessionActionResult,
  type SessionHistoryReader,
  type SessionDirectoryRow,
  type SessionEditableTailResult,
  type SessionTurn,
  type SessionTurnRead,
  type OpenAssistantTurnInput,
} from '@lody/shared/session-data';
import type { LoroDocumentManager, SessionDocument } from '@/lib/loro/doc';
import type { AcpSessionNotification, MessageContent, ModelInfo, SessionId } from '@lody/shared';
import type {
  InputSettlement,
  InputSettlementResult,
  TurnSettlement,
  TurnHistoryRepairResult,
} from './turn-settlement';
import type { SessionSnapshot } from '@lody/shared/session-data';
import {
  readDispatchHistory,
  readDispatchSelection,
  type SessionDispatchEntry,
  type SessionDispatchSelection,
  type SessionDispatchSelector,
} from './session-dispatch-history';

/**
 * Session control-plane port: queue state, metadata, promotion and steer ledgers,
 * and user-turn activation owned by the Session control document.
 */
export interface SessionControlPort {
  publishUserTurnActivation(userTurnId: string): Promise<void>;
  promoteQueuedTurn(input: QueuePromotionInput): Promise<QueuePromotionResult>;
  getMessageQueue(): Promise<readonly MessageQueueItem[]>;
  peekReadyMessageQueue(): Promise<MessageQueueItem | null>;
  removeMessageQueueItem(cid: string): Promise<void>;
  getMetaState(): Promise<SessionMeta | undefined>;
  getQueuePromotionRecord(operationId: string): Promise<SessionQueuePromotionRecord | undefined>;
  setQueuePromotionRecord(
    operationId: string,
    record: SessionQueuePromotionRecord | undefined
  ): Promise<void>;
  getSteerTurnStatuses(): Promise<SessionMeta['steerTurnStatuses']>;
  replaceSteerTurnStatuses(statuses: SessionMeta['steerTurnStatuses']): Promise<void>;
  getSteerOperationRecord(operationId: string): Promise<SessionSteerOperationRecord | undefined>;
  getSteerOperationLedger(): Promise<SessionMeta['steerOperationLedger']>;
  setSteerOperationRecord(
    operationId: string,
    record: SessionSteerOperationRecord | undefined
  ): Promise<void>;
  /** Stable identity used to correlate queue retries with one logical turn. */
  getQueueOperationId(item: MessageQueueItem): string;
}

/**
 * Read-only session history port: turn queries, transcripts, catch-up,
 * inspection, dispatch projections, and change subscriptions without write
 * or control-plane methods.
 */
export interface SessionHistoryReadPort {
  readonly kind: SessionHistoryBackendKind;
  readonly history: SessionHistoryReader;

  readHistory(): Promise<SessionHistoryInput[]>;
  readonly readHistoryInspection?: (
    query: import('@lody/shared').SessionHistoryInspectionQuery
  ) => Promise<import('@lody/shared').SessionHistoryReadResponse>;
  readonly readHistoryCatchup?: (
    query: import('./roost-history-catchup').RoostCatchupQuery,
    signal?: AbortSignal
  ) => Promise<import('@lody/shared').SessionHistoryReadResponse | undefined>;
  readonly readHistoryReplay?: (
    excludeTurnId?: string
  ) => Promise<import('@lody/shared').ReplayPromptResult>;
  /** The last `limit` visible turns; `hasMore` when an earlier visible turn exists. */
  readonly readHistoryTranscript?: (options: { limit?: number; reverse?: boolean }) => Promise<{
    /** Visible turns in all, when the reader knows them without reading every turn. */
    total?: number;
    hasMore: boolean;
    positions: number[];
    entries: SessionHistoryInput[];
  }>;
  readonly readHistoryEntry?: (turnId: string) => Promise<SessionHistoryInput | undefined>;
  foldHistory<T>(
    create: () => T,
    visit: (state: T, entry: SessionHistoryInput) => void
  ): Promise<T>;
  readHistoryQuery(options?: {
    from?: number;
    to?: number;
    transcriptVisibility?: boolean;
  }): Promise<readonly HistoryQueryRow[]>;
  readHistorySelection(
    select: (rows: readonly HistoryQueryRow[]) => readonly number[],
    options?: { transcriptVisibility?: boolean }
  ): Promise<SessionHistoryInput[]>;
  /** A write draining with the turn must not wait on optional projection I/O. */
  readonly readLatestGoal: (options?: { forWrite: true }) => Promise<SessionGoalMessage | null>;
  readonly readLatestUserId?: () => Promise<string | undefined>;
  readDispatchHistory(includeTurnIds: readonly string[]): Promise<SessionDispatchEntry[]>;
  readDispatchSelection(
    includeTurnIds: readonly string[],
    select: SessionDispatchSelector
  ): Promise<SessionDispatchSelection>;
  captureForkSnapshot(): Promise<SessionBackendForkSnapshot>;
  readHistoryCount(): Promise<number>;
  readHistoryDirectory(from: number, to: number): Promise<readonly SessionDirectoryRow[]>;
  readLatestTurn(role: SessionTurn['role']): Promise<SessionTurn | undefined>;
  readTurn(turnId: string): Promise<SessionTurnRead>;
  readTurnOutput(userTurnId: string): Promise<SessionHistoryInput[]>;
  /** Stable logical ordering metadata used to persist turn-scoped diff evidence. */
  getTurnStorageMetadata(
    turnId: string
  ): Promise<{ readonly capturedAtMs: number; readonly orderKey: string } | undefined>;
  /**
   * Read all candidate permission responses recorded for a request ID (e.g., all
   * sealed multi-writer Roost response records), so encrypted execution owners can
   * verify each candidate independently without an unauthorized record shadowing an
   * authorized signer.
   */
  readPermissionResponses?(
    requestId: string,
    options?: { readonly turnId?: string }
  ): Promise<import('@lody/shared').PermissionOutcome[]>;
  subscribeHistory(listener: () => void): () => void;
}

/**
 * Mutable session history port: turn appends, actions, imports, runtime config
 * patches, permission updates, persistence flush/sync, and lifecycle disposal.
 */
export interface SessionHistoryWritePort {
  readonly inputAcceptance?: import('@lody/shared/session-data').SessionInputAcceptance;

  initialize(options: { skipAutoRead: boolean }): Promise<void>;
  importForkHistory(
    snapshot: SessionBackendForkSnapshot,
    selection: readonly SessionHistoryInput[]
  ): Promise<void>;
  applyHistoryAction(action: HistoryAction): Promise<SessionActionResult>;
  applyHistoryImport(input: HistoryImportInput): Promise<SessionImportResult>;
  applyAcpRuntimeConfigPatch(
    basedOnUserTurnId: string,
    patch: SessionAcpRuntimeConfigPatch
  ): Promise<boolean>;
  /** Patches the current snapshot only while it belongs to `patch.acpSessionId`. */
  applyAcpRuntimeConfigPatchToCurrentSnapshot(
    patch: SessionAcpRuntimeConfigPatch
  ): Promise<boolean>;
  replaceEditableTail(input: ReplaceEditableTailInput): Promise<SessionEditableTailResult>;
  openAssistantTurn(input: OpenAssistantTurnInput): Promise<void>;
  respondPermission(
    requestId: string,
    outcome: import('@lody/shared').PermissionOutcome,
    options?: { readonly turnId?: string }
  ): Promise<boolean>;
  /**
   * Execution-machine authoritative permission persistence (Roost multi-writer):
   * writes the adopted outcome directly onto the assistant turn body (if
   * unsealed) or its state record (if sealed) so all replicas converge.
   */
  adoptPermissionOutcome?(
    requestId: string,
    outcome: import('@lody/shared').PermissionOutcome,
    options?: { readonly turnId?: string }
  ): Promise<boolean>;
  applyAgentBatch(input: SessionAgentBatchInput): Promise<void>;
  setPlan(entries: readonly SessionPlanEntry[]): Promise<void>;
  appendHistoryTurn(entry: SessionHistoryInput): Promise<void>;
  appendUserTurn(entry: SessionHistoryInput): Promise<void>;
  flushLocalWrites(): Promise<void>;
  waitUntilSynced(options?: { timeoutMs?: number }): Promise<boolean>;
  dispose?(): void | Promise<void>;
}

/**
 * Logical history and delivery operations consumed by session orchestration.
 *
 * This is intentionally narrower than `SessionDocument`: callers get the
 * domain history ports and control-plane operations, but not Loro containers,
 * mirrors, or repo handles. A Roost adapter can implement the same contract
 * while projecting physical segments into the same logical history.
 */
export interface SessionBackend
  extends SessionControlPort, SessionHistoryReadPort, SessionHistoryWritePort {
  /** An execution owner can repair its exact pair without discovering candidates. */
  readonly turnSettlement?: {
    readonly generation: string;
    readonly boundary: { generation: string; cursor: string } | undefined;
    /** Coordinator evidence must remain readable during projection repair. */
    readOutput(inputId: string): Promise<SessionHistoryInput[]>;
    membershipAt(
      inputId: string,
      boundary: { generation: string; cursor: string }
    ): Promise<'prior' | 'later' | 'missing'>;
    /** The live owner alone finalizes ACP output. Recovery can fill in both records. */
    settleInput(input: InputSettlement): Promise<InputSettlementResult>;
    repair(decision: TurnSettlement): Promise<TurnHistoryRepairResult>;
    ensureFailureNotice(decision: InputSettlement, notice: SessionHistoryInput): Promise<void>;
  };
}

/**
 * Finalization can still owe usage attribution and late tool evidence.
 * Roost's cursor pages read primary membership without the derived indexes.
 */
export async function* readRecentTurnDirectory(
  history: Pick<
    SessionHistoryReader,
    'count' | 'readDirectory' | 'readLatestDirectoryPage' | 'readOlderDirectoryPage'
  >
): AsyncGenerator<SessionDirectoryRow> {
  const limit = 40;
  if (history.readLatestDirectoryPage && history.readOlderDirectoryPage) {
    let page = await history.readLatestDirectoryPage(limit);
    for (;;) {
      for (let i = page.rows.length - 1; i >= 0; i--) yield page.rows[i]!;
      if (!page.hasMoreOlder || !page.cursor) return;
      page = await history.readOlderDirectoryPage(page.cursor, limit);
    }
  }
  for (let end = await history.count(); end > 0; end -= limit) {
    const rows = await history.readDirectory(Math.max(0, end - limit), end);
    for (let i = rows.length - 1; i >= 0; i--) yield rows[i]!;
  }
}

/** Opaque source snapshot plus the logical rows needed to select a fork range. */
export type SessionBackendForkSnapshot = {
  readonly backendKind: SessionHistoryBackendKind;
  readonly history: readonly SessionHistoryInput[];
  /** Passed through to the destination backend; callers must not inspect it. */
  readonly storageSnapshot: unknown;
};

export const getSteerOperationId = (userTurnId: string): string => `steer:${userTurnId.trim()}`;

export const queuedInputId = (item: MessageQueueItem): string =>
  item.userTurnId?.trim() || `queued-${item.$cid}`;

export async function pauseQueuedDrafts(
  doc: SessionDocument,
  canceled: (inputId: string) => boolean = () => true
) {
  const ids = (await doc.getMessageQueue())
    .filter((item) => !item.paused && canceled(queuedInputId(item)))
    .map((item) => item.$cid);
  if (ids.length) await doc.pauseMessageQueueItems(ids);
}

export type QueuePromotionInput = {
  item: MessageQueueItem;
  entry: SessionHistoryInput;
  operationId: string;
  /**
   * History evidence gathered by the caller's dispatch snapshot. Supplying it
   * keeps queue promotion from materializing the full conversation a second
   * time on the long-dialogue hot path.
   */
  existingEntry?: SessionHistoryInput;
};

export type SessionAgentBatchInput = {
  readonly notifications?: readonly AcpSessionNotification[];
  readonly contents?: readonly MessageContent[];
  /**
   * Stable per-item identities aligned with `notifications` or `contents`.
   * Backends must make a retry with the same identity idempotent, including
   * when an earlier item in the batch committed before a later item failed.
   */
  readonly operationIds?: readonly string[];
  readonly targetAssistantEntryId?: string;
  /** Captured with the assistant ID at enqueue time, including when ACP creates the reply. */
  readonly targetUserTurnId?: string;
  readonly entryBound?: boolean;
  readonly model?: ModelInfo;
  readonly createId?: () => string;
  readonly now?: () => string;
};

export type QueuePromotionResult = {
  status: 'applied' | 'already-applied';
  operationId: string;
  entry: SessionHistoryInput;
};

/** Read the first stored occurrence, retaining duplicate-ID semantics on Loro. */
export async function readHistoryEntry(
  backend: Pick<SessionHistoryReadPort, 'readHistoryEntry' | 'readHistorySelection'>,
  turnId: string
): Promise<SessionHistoryInput | undefined> {
  if (backend.readHistoryEntry) return backend.readHistoryEntry(turnId);
  const [entry] = await backend.readHistorySelection((rows) => {
    const index = rows.findIndex((row) => row.id === turnId);
    return index < 0 ? [] : [index];
  });
  return entry;
}

/** Explicit failure when a persisted backend has no installed product adapter. */
export class SessionBackendUnavailableError extends Error {
  readonly code = 'session_backend_unavailable';

  constructor(
    readonly backend: SessionHistoryBackendKind,
    sessionId: string
  ) {
    super(`Session backend "${backend}" is not available for session ${sessionId}`);
    this.name = 'SessionBackendUnavailableError';
  }
}

class LoroSessionBackend implements SessionBackend {
  readonly kind = 'loro' as const;

  constructor(
    private readonly sessionDoc: SessionDocument,
    private readonly fallbackMeta?: Pick<SessionMeta, 'historyBackend'> | SessionMeta | null
  ) {}

  get history(): SessionHistoryReader {
    return this.sessionDoc.sessionData.history;
  }

  async initialize(options: { skipAutoRead: boolean }): Promise<void> {
    if (options.skipAutoRead) return;
    this.sessionDoc.attachAutoRead();
    this.sessionDoc.attachModelSummary();
    await this.sessionDoc.markLatestUserHistoryAsSeenIfNeeded();
  }

  /** Compatibility surface for older data-only SessionDocument fixtures. */
  private get queuePort() {
    return this.sessionDoc as unknown as {
      appendUserTurn?: (entry: SessionHistoryInput) => Promise<void>;
      publishUserTurnActivation?: (userTurnId: string) => Promise<void>;
      getMessageQueue?: () => Promise<MessageQueueItem[]>;
      peekReadyMessageQueue?: () => Promise<MessageQueueItem | null>;
      removeMessageQueueItem?: (cid: string) => Promise<void>;
      getMetaState?: () => Promise<SessionMeta | undefined>;
      getQueuePromotionRecord?: (
        operationId: string
      ) => Promise<SessionQueuePromotionRecord | undefined>;
      setQueuePromotionRecord?: (
        operationId: string,
        record: SessionQueuePromotionRecord | undefined
      ) => Promise<void>;
      getSteerTurnStatuses?: () => Promise<SessionMeta['steerTurnStatuses']>;
      replaceSteerTurnStatuses?: (statuses: SessionMeta['steerTurnStatuses']) => Promise<void>;
      getSteerOperationRecord?: (
        operationId: string
      ) => Promise<SessionSteerOperationRecord | undefined>;
      getSteerOperationLedger?: () => Promise<SessionMeta['steerOperationLedger']>;
      setSteerOperationRecord?: (
        operationId: string,
        record: SessionSteerOperationRecord | undefined
      ) => Promise<void>;
    };
  }

  async readHistory(): Promise<SessionHistoryInput[]> {
    return readSessionHistory(this.sessionDoc.sessionData.history) as SessionHistoryInput[];
  }

  async foldHistory<T>(
    create: () => T,
    visit: (state: T, entry: SessionHistoryInput) => void
  ): Promise<T> {
    const state = create();
    this.sessionDoc.sessionData.writer.forEachStored((entry) => visit(state, entry));
    return state;
  }

  async readHistoryQuery(options?: {
    from?: number;
    to?: number;
    transcriptVisibility?: boolean;
  }): Promise<readonly HistoryQueryRow[]> {
    return this.sessionDoc.sessionData.writer.readQuery(options);
  }

  /** Reads back from the tail only as far as the limit needs. */
  async readHistorySelection(
    select: (rows: readonly HistoryQueryRow[]) => readonly number[],
    options?: { transcriptVisibility?: boolean }
  ): Promise<SessionHistoryInput[]> {
    return this.sessionDoc.sessionData.writer.readSelected(select, options);
  }

  async readLatestGoal(): Promise<SessionGoalMessage | null> {
    return this.sessionDoc.sessionData.readLatestGoal();
  }

  async readLatestUserId(): Promise<string | undefined> {
    return this.sessionDoc.sessionData.readLatestUserId();
  }

  readDispatchHistory(includeTurnIds: readonly string[]): Promise<SessionDispatchEntry[]> {
    return readDispatchHistory(this.history, includeTurnIds);
  }

  readDispatchSelection(
    includeTurnIds: readonly string[],
    select: SessionDispatchSelector
  ): Promise<SessionDispatchSelection> {
    return readDispatchSelection(this.history, includeTurnIds, select);
  }

  async captureForkSnapshot(): Promise<SessionBackendForkSnapshot> {
    const storageSnapshot = await this.sessionDoc.sessionData.snapshots.capture();
    return {
      backendKind: this.kind,
      history: storageSnapshot.history,
      storageSnapshot,
    };
  }

  async importForkHistory(
    snapshot: SessionBackendForkSnapshot,
    selection: readonly SessionHistoryInput[]
  ): Promise<void> {
    if (snapshot.backendKind !== this.kind) {
      throw new Error(
        `Cannot import ${snapshot.backendKind} fork snapshot into ${this.kind} history`
      );
    }
    await this.sessionDoc.sessionData.snapshots.copyFrom(
      snapshot.storageSnapshot as SessionSnapshot,
      selection as unknown as readonly SessionTurn[]
    );
  }

  async readHistoryCount(): Promise<number> {
    return await this.sessionDoc.sessionData.history.count();
  }

  async readHistoryDirectory(from: number, to: number): Promise<readonly SessionDirectoryRow[]> {
    return await this.sessionDoc.sessionData.history.readDirectory(from, to);
  }

  async readLatestTurn(role: SessionTurn['role']): Promise<SessionTurn | undefined> {
    return readLatestHistoryTurn(this.sessionDoc.sessionData.history, role);
  }

  readTurn(turnId: string): Promise<SessionTurnRead> {
    return Promise.resolve(this.sessionDoc.sessionData.history.readTurn(turnId));
  }

  async readTurnOutput(userTurnId: string): Promise<SessionHistoryInput[]> {
    return (await this.sessionDoc.sessionData.history.readTurnOutput(
      userTurnId
    )) as SessionHistoryInput[];
  }

  async getTurnStorageMetadata(
    turnId: string
  ): Promise<{ readonly capturedAtMs: number; readonly orderKey: string } | undefined> {
    return (
      this.sessionDoc as unknown as {
        getAssistantHistoryEntryTurnStorageMetadata?: (
          turnId: string
        ) => { readonly capturedAtMs: number; readonly orderKey: string } | undefined;
      }
    ).getAssistantHistoryEntryTurnStorageMetadata?.(turnId);
  }

  subscribeHistory(listener: () => void): () => void {
    const observation = this.sessionDoc.sessionData.history.observe(() => listener());
    return () => observation.unsubscribe();
  }

  applyHistoryAction(action: HistoryAction): Promise<SessionActionResult> {
    return this.sessionDoc.sessionData.commands.applyHistoryAction(action);
  }

  applyHistoryImport(input: HistoryImportInput): Promise<SessionImportResult> {
    return this.sessionDoc.sessionData.commands.applyHistoryImport(input);
  }

  async applyAcpRuntimeConfigPatch(
    basedOnUserTurnId: string,
    patch: SessionAcpRuntimeConfigPatch
  ): Promise<boolean> {
    return this.sessionDoc.applyAcpRuntimeConfigPatch(basedOnUserTurnId, patch);
  }

  applyAcpRuntimeConfigPatchToCurrentSnapshot(
    patch: SessionAcpRuntimeConfigPatch
  ): Promise<boolean> {
    return this.sessionDoc.applyAcpRuntimeConfigPatchToCurrentSnapshot(patch);
  }

  replaceEditableTail(input: ReplaceEditableTailInput): Promise<SessionEditableTailResult> {
    return this.sessionDoc.sessionData.commands.replaceEditableTail(input);
  }

  openAssistantTurn(input: OpenAssistantTurnInput): Promise<void> {
    return this.sessionDoc.agentWrites.openAssistantTurn(input);
  }

  respondPermission(
    requestId: string,
    outcome: import('@lody/shared').PermissionOutcome,
    options?: { readonly turnId?: string }
  ): Promise<boolean> {
    return this.sessionDoc.sessionData.commands.respondPermission(requestId, outcome, options);
  }

  applyAgentBatch(input: SessionAgentBatchInput): Promise<void> {
    return this.sessionDoc.agentWrites.applyAgentBatch(input);
  }

  setPlan(entries: readonly SessionPlanEntry[]): Promise<void> {
    return this.sessionDoc.setPlan(entries as SessionPlanEntry[]);
  }

  appendUserTurn(entry: SessionHistoryInput): Promise<void> {
    return this.sessionDoc.appendUserTurn(entry);
  }

  publishUserTurnActivation(userTurnId: string): Promise<void> {
    return this.queuePort.publishUserTurnActivation?.(userTurnId) ?? Promise.resolve();
  }

  appendHistoryTurn(entry: SessionHistoryInput): Promise<void> {
    return this.sessionDoc.sessionData.commands.appendTurn(entry as unknown as SessionTurn);
  }

  async promoteQueuedTurn(input: QueuePromotionInput): Promise<QueuePromotionResult> {
    const { item, entry, operationId } = input;
    if (operationId !== this.getQueueOperationId(item)) {
      throw new Error(`Queue promotion operation does not match queue row ${item.$cid}`);
    }
    if (entry.role !== 'user' || entry.id.trim().length === 0 || entry.id !== entry.id.trim()) {
      throw new Error(`Queue promotion requires a user entry with a stable id`);
    }

    const prior = await this.getQueuePromotionRecord(operationId);
    let existing =
      input.existingEntry?.role === 'user' && input.existingEntry.id === entry.id
        ? input.existingEntry
        : undefined;
    if (!existing) {
      const read = await this.readTurn(entry.id);
      existing =
        read.state === 'ready' && read.turn.role === 'user'
          ? (read.turn as SessionHistoryInput)
          : undefined;
    }
    const alreadyAccepted =
      existing !== undefined ||
      prior?.state === 'history_accepted' ||
      prior?.state === 'activation_published' ||
      prior?.state === 'queue_consumed';

    if (!alreadyAccepted) {
      let preparedReceiptError: unknown;
      try {
        await this.setQueuePromotionRecord(operationId, {
          queueCid: item.$cid,
          userTurnId: entry.id,
          state: 'prepared',
          updatedAt: Date.now(),
        });
      } catch (error) {
        // History is itself an exact idempotency witness. If the control-plane
        // receipt is temporarily unavailable, still accept the turn once so a
        // retry can discover that precise row instead of losing the queue item.
        preparedReceiptError = error;
      }
      // Production uses the receipt-aware split writes. Legacy data-only
      // fixtures expose appendUserTurn, which preserves their old atomic
      // history-plus-activation behavior for tests and migration callers.
      if (
        typeof this.queuePort.getQueuePromotionRecord === 'function' &&
        typeof this.queuePort.setQueuePromotionRecord === 'function'
      ) {
        await this.sessionDoc.sessionData.commands.appendTurn(entry as unknown as SessionTurn);
      } else if (this.queuePort.appendUserTurn) {
        await this.queuePort.appendUserTurn(entry);
      } else {
        await this.sessionDoc.sessionData.commands.appendTurn(entry as unknown as SessionTurn);
      }
      if (preparedReceiptError) throw preparedReceiptError;
      await this.setQueuePromotionRecord(operationId, {
        queueCid: item.$cid,
        userTurnId: entry.id,
        state: 'history_accepted',
        updatedAt: Date.now(),
      });
    }

    // Activation is deliberately replayable. If the process died after the
    // history commit, this write repairs the pointer before consuming the row.
    await this.publishUserTurnActivation(entry.id);
    await this.setQueuePromotionRecord(operationId, {
      queueCid: item.$cid,
      userTurnId: entry.id,
      state: 'activation_published',
      updatedAt: Date.now(),
    });
    await this.removeMessageQueueItem(item.$cid);
    await this.setQueuePromotionRecord(operationId, {
      queueCid: item.$cid,
      userTurnId: entry.id,
      state: 'queue_consumed',
      updatedAt: Date.now(),
    });

    return {
      status: alreadyAccepted ? 'already-applied' : 'applied',
      operationId,
      entry: existing ?? entry,
    };
  }

  getMessageQueue(): Promise<readonly MessageQueueItem[]> {
    return this.queuePort.getMessageQueue?.() ?? Promise.resolve([]);
  }

  peekReadyMessageQueue(): Promise<MessageQueueItem | null> {
    if (this.queuePort.peekReadyMessageQueue) return this.queuePort.peekReadyMessageQueue();
    return (
      this.queuePort
        .getMessageQueue?.()
        .then((queue) => queue.find((item) => !item.paused) ?? null) ?? Promise.resolve(null)
    );
  }

  removeMessageQueueItem(cid: string): Promise<void> {
    return this.queuePort.removeMessageQueueItem?.(cid) ?? Promise.resolve();
  }

  getMetaState(): Promise<SessionMeta | undefined> {
    return (
      this.queuePort.getMetaState?.() ??
      Promise.resolve(this.fallbackMeta as SessionMeta | undefined)
    );
  }

  getQueuePromotionRecord(operationId: string): Promise<SessionQueuePromotionRecord | undefined> {
    return this.queuePort.getQueuePromotionRecord?.(operationId) ?? Promise.resolve(undefined);
  }

  setQueuePromotionRecord(
    operationId: string,
    record: SessionQueuePromotionRecord | undefined
  ): Promise<void> {
    return this.queuePort.setQueuePromotionRecord?.(operationId, record) ?? Promise.resolve();
  }

  getSteerTurnStatuses(): Promise<SessionMeta['steerTurnStatuses']> {
    return (
      this.queuePort.getSteerTurnStatuses?.() ??
      Promise.resolve((this.fallbackMeta as SessionMeta | undefined)?.steerTurnStatuses)
    );
  }

  replaceSteerTurnStatuses(statuses: SessionMeta['steerTurnStatuses']): Promise<void> {
    if (this.queuePort.replaceSteerTurnStatuses) {
      return this.queuePort.replaceSteerTurnStatuses(statuses);
    }
    if (this.fallbackMeta) {
      (this.fallbackMeta as SessionMeta).steerTurnStatuses = statuses;
    }
    return Promise.resolve();
  }

  getSteerOperationRecord(operationId: string): Promise<SessionSteerOperationRecord | undefined> {
    return (
      this.queuePort.getSteerOperationRecord?.(operationId) ??
      Promise.resolve(
        (this.fallbackMeta as SessionMeta | undefined)?.steerOperationLedger?.[operationId]
      )
    );
  }

  getSteerOperationLedger(): Promise<SessionMeta['steerOperationLedger']> {
    return (
      this.queuePort.getSteerOperationLedger?.() ??
      Promise.resolve((this.fallbackMeta as SessionMeta | undefined)?.steerOperationLedger)
    );
  }

  setSteerOperationRecord(
    operationId: string,
    record: SessionSteerOperationRecord | undefined
  ): Promise<void> {
    if (this.queuePort.setSteerOperationRecord) {
      return this.queuePort.setSteerOperationRecord(operationId, record);
    }
    if (this.fallbackMeta) {
      const ledger = { ...((this.fallbackMeta as SessionMeta).steerOperationLedger ?? {}) };
      if (record) ledger[operationId] = record;
      else delete ledger[operationId];
      (this.fallbackMeta as SessionMeta).steerOperationLedger = ledger;
    }
    return Promise.resolve();
  }

  flushLocalWrites(): Promise<void> {
    return this.sessionDoc.flushLocalWrites();
  }

  waitUntilSynced(options?: { timeoutMs?: number }): Promise<boolean> {
    return this.sessionDoc.waitUntilSynced(options);
  }

  getQueueOperationId(item: MessageQueueItem): string {
    return item.operationId ?? `queue:${item.userTurnId?.trim() || item.$cid}`;
  }
}

export type SessionBackendFactory = (
  sessionDoc: SessionDocument,
  meta?: Pick<SessionMeta, 'historyBackend'> | null
) => SessionBackend | Promise<SessionBackend>;

type SessionBackendBinding = {
  readonly kind: SessionHistoryBackendKind;
  readonly backend: Promise<SessionBackend>;
  disposal?: Promise<void>;
  disposalAttempted?: boolean;
};

const disposeBinding = (
  sessionDoc: SessionDocument,
  binding: SessionBackendBinding
): Promise<void> => {
  binding.disposalAttempted = true;
  if (!binding.disposal) {
    let attempt: Promise<void> | undefined;
    attempt = (async () => {
      let backend: SessionBackend;
      try {
        backend = await binding.backend;
      } catch (error) {
        if (sessionBackendBindings.get(sessionDoc) === binding) {
          sessionBackendBindings.delete(sessionDoc);
        }
        throw error;
      }
      try {
        await backend.dispose?.();
      } catch (error) {
        if (binding.disposal === attempt) {
          binding.disposal = undefined;
        }
        throw error;
      }
      if (sessionBackendBindings.get(sessionDoc) === binding) {
        sessionBackendBindings.delete(sessionDoc);
      }
    })();
    binding.disposal = attempt;
  }
  return binding.disposal;
};

/** One backend instance owns one opened session document for its whole lifetime. */
const sessionBackendBindings = new WeakMap<object, SessionBackendBinding>();
const sessionBackendFactories = new Map<SessionHistoryBackendKind, SessionBackendFactory>();

sessionBackendFactories.set('loro', (sessionDoc, meta) => new LoroSessionBackend(sessionDoc, meta));

/** Register a backend without importing its storage library into session orchestration. */
export function registerSessionBackendFactory(
  kind: SessionHistoryBackendKind,
  factory: SessionBackendFactory
): () => void {
  if (kind === 'loro') throw new Error('The Loro backend factory is built in');
  if (sessionBackendFactories.has(kind)) {
    throw new Error(`A session backend factory is already registered for ${kind}`);
  }
  sessionBackendFactories.set(kind, factory);
  return () => {
    if (sessionBackendFactories.get(kind) === factory) sessionBackendFactories.delete(kind);
  };
}

/**
 * Daemon composition for Roost history: a Session owned by another machine uses
 * the owner route; this machine's Sessions, or ones whose owner is not yet known,
 * keep the installed local owner.
 */
export function routeRemoteOwnedSessionHistory(
  localMachineId: string,
  remote: SessionBackendFactory
): SessionBackendFactory {
  return async (sessionDoc, meta) => {
    const owner = (await (sessionDoc.getMetaState?.() ?? Promise.resolve(undefined)))?.machineId;
    if (owner && owner !== localMachineId) return await remote(sessionDoc, meta);
    const local = sessionBackendFactories.get('roost');
    if (!local) throw new SessionBackendUnavailableError('roost', sessionDoc.sessionId);
    return await local(sessionDoc, meta);
  };
}

/** Legacy documents without a discriminator remain Loro-backed. */
export function resolveSessionBackendKind(
  meta?: Pick<SessionMeta, 'historyBackend'> | null
): SessionHistoryBackendKind {
  return resolveSessionHistoryBackendKind(meta);
}

/**
 * Build the backend for one already-open session. Backend choice is fixed by
 * session metadata; there is deliberately no per-operation fallback.
 */
export async function createSessionBackend(
  sessionDoc: SessionDocument,
  meta?: Pick<SessionMeta, 'historyBackend'> | null
): Promise<SessionBackend> {
  if (sessionDoc.isDestroyed) {
    throw new Error(`Session doc ${sessionDoc.sessionId} is destroyed`);
  }
  const existing = sessionBackendBindings.get(sessionDoc);
  if (existing) {
    if (meta !== undefined) {
      const requestedKind = resolveSessionBackendKind(meta);
      if (existing.kind !== requestedKind) {
        throw new Error(
          `Session backend changed for ${sessionDoc.sessionId}: ${existing.kind} -> ${requestedKind}`
        );
      }
    }
    const resolved = await existing.backend;
    if (sessionDoc.isDestroyed) {
      await disposeBinding(sessionDoc, existing).catch(() => undefined);
      throw new Error(`Session doc ${sessionDoc.sessionId} is destroyed`);
    }
    return resolved;
  }
  const sessionMeta =
    meta === undefined ? await (sessionDoc.getMetaState?.() ?? Promise.resolve(undefined)) : meta;
  if (sessionDoc.isDestroyed) {
    throw new Error(`Session doc ${sessionDoc.sessionId} is destroyed`);
  }
  const kind = resolveSessionBackendKind(sessionMeta);
  const factory =
    kind === 'roost'
      ? (sessionDoc.historyBackendFactory ?? sessionBackendFactories.get(kind))
      : sessionBackendFactories.get(kind);
  if (!factory) throw new SessionBackendUnavailableError(kind, sessionDoc.sessionId);
  const backend = Promise.resolve().then(() => factory(sessionDoc, sessionMeta));
  const binding: SessionBackendBinding = { kind, backend };
  sessionBackendBindings.set(sessionDoc, binding);
  try {
    const resolved = await backend;
    if (sessionDoc.isDestroyed) {
      await disposeBinding(sessionDoc, binding);
      throw new Error(`Session doc ${sessionDoc.sessionId} was destroyed during backend creation`);
    }
    if (resolved.kind !== kind) {
      throw new Error(
        `Session backend factory returned ${resolved.kind} for ${sessionDoc.sessionId}; expected ${kind}`
      );
    }
    return resolved;
  } catch (error) {
    if (sessionBackendBindings.get(sessionDoc) === binding && !binding.disposalAttempted)
      sessionBackendBindings.delete(sessionDoc);
    throw error;
  }
}

/** Release backend-owned observers and storage handles before the session doc closes. */
export async function disposeSessionBackend(sessionDoc: SessionDocument): Promise<void> {
  const binding = sessionBackendBindings.get(sessionDoc);
  if (!binding) return;
  await disposeBinding(sessionDoc, binding);
}

export {
  createRoostSessionBackendFactory,
  RoostSessionBackend,
  type RoostSessionBackendServiceFactory,
  type RoostSessionBackendServices,
} from './roost-session-backend';

/** A transcript read: a direct transcript reader, or a selection over the stored history. */
export type SessionTranscriptSource =
  | Required<Pick<SessionHistoryReadPort, 'readHistoryTranscript'>>
  | Pick<SessionHistoryReadPort, 'readHistorySelection' | 'readHistoryTranscript'>;

/**
 * What a read-only report needs from a Session: no write methods, so a
 * check-then-write cannot be built on it (the daemon idle-read boundary).
 */
export type SessionReadPort = Pick<
  SessionHistoryReadPort,
  'history' | 'readHistoryDirectory' | 'readTurn' | 'readHistory' | 'readLatestGoal'
> &
  Pick<SessionControlPort, 'getMessageQueue'> &
  SessionTranscriptSource;

/**
 * Read access for a report: an idle native Session is read from the engine
 * without opening or caching its replica; otherwise the replica serves it.
 */
export async function openSessionReadPort(
  manager: Pick<LoroDocumentManager, 'openIdleSessionReader' | 'getOrCreateSessionDoc'>,
  sessionId: SessionId,
  meta?: Pick<SessionMeta, 'historyBackend'> | null
): Promise<SessionReadPort> {
  const idle = await manager.openIdleSessionReader(sessionId);
  if (idle) return idle;
  const sessionDoc = await manager.getOrCreateSessionDoc(sessionId);
  return await createSessionBackend(
    sessionDoc,
    meta === undefined ? await sessionDoc.getMetaState() : meta
  );
}
