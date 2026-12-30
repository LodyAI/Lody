import {
  type MessageQueueItem,
  normalizeSessionTurnInputConfig,
  type PermissionOutcome,
  type SessionAcpRuntimeConfigPatch,
  type SessionHistoryInput,
  type SessionHistoryBackendKind,
  type SessionMeta,
  type SessionPlanEntry,
  type SessionQueuePromotionRecord,
  type SessionSteerOperationRecord,
} from '@lody/shared';
import { resolveSessionHistoryStatus } from '@lody/shared';
import {
  readLatestTurn as readLatestHistoryTurn,
  type HistoryAction,
  type HistoryImportInput,
  type OpenAssistantTurnInput,
  type ReplaceEditableTailInput,
  type RoostSessionData,
  type SessionActionResult,
  type SessionDirectoryRow,
  type SessionEditableTailResult,
  type SessionHistoryReader,
  type SessionImportResult,
  type SessionSnapshot,
  type SessionTurn,
  type SessionTurnRead,
} from '@lody/shared/session-data';
import type { SessionDocument } from '@/lib/loro/doc';
import type { SessionAgentWrites } from '@/lib/loro/session-agent-writes';
import {
  readDispatchHistory,
  readDispatchSelection,
  type SessionDispatchEntry,
  type SessionDispatchSelection,
  type SessionDispatchSelector,
} from './session-dispatch-history';
import type {
  QueuePromotionInput,
  QueuePromotionResult,
  SessionAgentBatchInput,
  SessionBackend,
  SessionBackendFactory,
  SessionBackendForkSnapshot,
} from './session-backend';

/**
 * Runtime services owned by the Roost adapter. The control document remains
 * Loro-owned; this object owns only the selected session's history and its
 * history-local write implementation.
 */
export type RoostSessionBackendServices = {
  readonly sessionData: RoostSessionData;
  readonly turnSettlement?: SessionBackend['turnSettlement'];
  readonly readHistoryInspection?: SessionBackend['readHistoryInspection'];
  readonly readHistoryCatchup?: SessionBackend['readHistoryCatchup'];
  readonly readHistoryReplay?: SessionBackend['readHistoryReplay'];
  readonly readHistoryTranscript?: SessionBackend['readHistoryTranscript'];
  readonly readHistoryEntry?: SessionBackend['readHistoryEntry'];
  readonly readLatestGoal?: SessionBackend['readLatestGoal'];
  readonly foldHistory?: <T>(
    create: () => T,
    visit: (state: T, entry: SessionHistoryInput) => void
  ) => Promise<T>;
  readonly readHistoryQuery?: (options?: {
    from?: number;
    to?: number;
    transcriptVisibility?: boolean;
  }) => Promise<readonly import('@lody/shared/session-data').HistoryQueryRow[]>;
  readonly readHistorySelection?: (
    select: (
      rows: readonly import('@lody/shared/session-data').HistoryQueryRow[]
    ) => readonly number[],
    options?: { transcriptVisibility?: boolean }
  ) => Promise<SessionHistoryInput[]>;
  readonly readLatestUserId?: () => Promise<string | undefined>;
  readonly agentWrites: SessionAgentWrites;
  readonly adoptPermissionOutcome?: SessionBackend['adoptPermissionOutcome'];
  readonly readPermissionResponses?: SessionBackend['readPermissionResponses'];
  readonly setPlan: (entries: readonly SessionPlanEntry[]) => Promise<void>;
  readonly readDispatchHistory?: (
    includeTurnIds: readonly string[]
  ) => Promise<SessionDispatchEntry[]>;
  readonly readDispatchSelection?: (
    includeTurnIds: readonly string[],
    select: SessionDispatchSelector
  ) => Promise<SessionDispatchSelection>;
  readonly initialize?: (options: { readonly skipAutoRead: boolean }) => Promise<void>;
  /**
   * True for non-owner read replicas: opening the session never arms auto-read
   * seen-marking writes or pins an observation listener for auto-read.
   */
  readonly disableAutoRead?: boolean;
  readonly flushLocalWrites?: () => Promise<void>;
  /**
   * Confirms local history durability and any backend-owned synchronization
   * that actually exists. A true result is not a claim that Roost history
   * reached a remote server unless the host supplies that implementation.
   */
  readonly waitUntilSynced?: (options?: { readonly timeoutMs?: number }) => Promise<boolean>;
  readonly getTurnStorageMetadata?: (
    turnId: string
  ) => Promise<{ readonly capturedAtMs: number; readonly orderKey: string } | undefined>;
  readonly dispose?: () => void | Promise<void>;
};

export type RoostSessionBackendServiceFactory = (
  sessionDoc: SessionDocument,
  meta?: Pick<SessionMeta, 'historyBackend'> | null
) => RoostSessionBackendServices | Promise<RoostSessionBackendServices>;

/**
 * A backend implementation for an already-created Roost history service.
 *
 * This class intentionally does not construct a Roost owner. The host supplies
 * the owner through `RoostSessionBackendServices`; this keeps identity, local
 * database, and browser/Node lifecycle outside session orchestration while
 * allowing the rest of Lody to use the normal SessionBackend contract.
 */
export class RoostSessionBackend implements SessionBackend {
  readonly kind: SessionHistoryBackendKind = 'roost';
  private autoReadUnsubscribe: (() => void) | undefined;
  private autoReadInFlight: Promise<void> | undefined;

  constructor(
    private readonly sessionDoc: SessionDocument,
    private readonly services: RoostSessionBackendServices,
    private readonly fallbackMeta?: Pick<SessionMeta, 'historyBackend'> | SessionMeta | null
  ) {}

  get history(): SessionHistoryReader {
    return this.services.sessionData.history;
  }

  get turnSettlement() {
    return this.services.turnSettlement;
  }

  get readHistoryInspection() {
    return this.services.readHistoryInspection;
  }

  get readHistoryCatchup() {
    return this.services.readHistoryCatchup;
  }

  get readHistoryReplay() {
    return this.services.readHistoryReplay;
  }

  get readHistoryTranscript() {
    return this.services.readHistoryTranscript;
  }

  get readHistoryEntry() {
    return this.services.readHistoryEntry;
  }

  async foldHistory<T>(
    create: () => T,
    visit: (state: T, entry: SessionHistoryInput) => void
  ): Promise<T> {
    if (!this.services.foldHistory) throw new Error('History traversal is unavailable');
    return this.services.foldHistory(create, visit);
  }

  async readHistoryQuery(options?: { from?: number; to?: number; transcriptVisibility?: boolean }) {
    if (!this.services.readHistoryQuery)
      throw new Error('Selective history queries are unavailable');
    return this.services.readHistoryQuery(options);
  }

  async readHistorySelection(
    select: (
      rows: readonly import('@lody/shared/session-data').HistoryQueryRow[]
    ) => readonly number[],
    options?: { transcriptVisibility?: boolean }
  ) {
    if (!this.services.readHistorySelection)
      throw new Error('Selective history queries are unavailable');
    return this.services.readHistorySelection(select, options);
  }

  readonly readLatestGoal: SessionBackend['readLatestGoal'] = async (options) => {
    if (this.services.readLatestGoal) return this.services.readLatestGoal(options);
    const history = await this.readHistorySelection((rows) => {
      for (let index = rows.length - 1; index >= 0; index--)
        if (
          rows[index]?.items?.some(
            (item) =>
              item.type === 'goal' &&
              typeof item.threadId === 'string' &&
              typeof item.objective === 'string' &&
              typeof item.status === 'string'
          )
        )
          return [index];
      return [];
    });
    for (let index = (history[0]?.items?.length ?? 0) - 1; index >= 0; index--) {
      const item = history[0]?.items?.[index];
      if (
        item?.type === 'goal' &&
        typeof item.threadId === 'string' &&
        typeof item.objective === 'string' &&
        typeof item.status === 'string'
      )
        return item;
    }
    return null;
  };

  get readLatestUserId() {
    return this.services.readLatestUserId;
  }

  get inputAcceptance() {
    return this.services.sessionData.inputAcceptance;
  }

  async initialize(options: { skipAutoRead: boolean }): Promise<void> {
    await this.services.initialize?.(options);
    if (options.skipAutoRead || this.services.disableAutoRead) return;

    const markLatestPendingUserAsSeen = async (): Promise<void> => {
      if (this.autoReadInFlight) return this.autoReadInFlight;
      const run = (async () => {
        const latestUser = await this.readLatestTurn('user');
        if (!latestUser || resolveSessionHistoryStatus(latestUser) !== 'pending') return;
        await this.applyHistoryAction({
          kind: 'user-status',
          turnId: latestUser.id,
          status: 'seen',
        });
      })();
      this.autoReadInFlight = run;
      try {
        await run;
      } finally {
        if (this.autoReadInFlight === run) this.autoReadInFlight = undefined;
      }
    };

    const observation = this.history.observe(() => {
      void markLatestPendingUserAsSeen().catch(() => {});
    });
    void observation.initial.catch(() => {});
    void observation.initialPage?.catch(() => {});
    this.autoReadUnsubscribe = observation.unsubscribe;
    await markLatestPendingUserAsSeen();
  }

  async readHistory(): Promise<SessionHistoryInput[]> {
    const entries = await this.history.readAll();
    return entries.map((entry) => ({
      ...entry,
      inputConfig: (() => {
        try {
          return normalizeSessionTurnInputConfig(entry.inputConfig);
        } catch {
          return undefined;
        }
      })(),
    })) as SessionHistoryInput[];
  }

  readDispatchHistory(includeTurnIds: readonly string[]): Promise<SessionDispatchEntry[]> {
    return (
      this.services.readDispatchHistory?.(includeTurnIds) ??
      readDispatchHistory(this.history, includeTurnIds)
    );
  }

  readDispatchSelection(
    includeTurnIds: readonly string[],
    select: SessionDispatchSelector
  ): Promise<SessionDispatchSelection> {
    return (
      this.services.readDispatchSelection?.(includeTurnIds, select) ??
      readDispatchSelection(this.history, includeTurnIds, select)
    );
  }

  async captureForkSnapshot(): Promise<SessionBackendForkSnapshot> {
    const storageSnapshot = await this.services.sessionData.snapshots.capture();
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
    await this.services.sessionData.snapshots.copyFrom(
      snapshot.storageSnapshot as SessionSnapshot,
      selection as unknown as readonly SessionTurn[]
    );
  }

  async readHistoryCount(): Promise<number> {
    return await this.history.count();
  }

  async readHistoryDirectory(from: number, to: number): Promise<readonly SessionDirectoryRow[]> {
    return await this.history.readDirectory(from, to);
  }

  async readLatestTurn(role: SessionTurn['role']): Promise<SessionTurn | undefined> {
    return readLatestHistoryTurn(this.history, role);
  }

  readTurn(turnId: string): Promise<SessionTurnRead> {
    return Promise.resolve(this.history.readTurn(turnId));
  }

  async readTurnOutput(userTurnId: string): Promise<SessionHistoryInput[]> {
    return (await this.history.readTurnOutput(userTurnId)) as SessionHistoryInput[];
  }

  async getTurnStorageMetadata(
    turnId: string
  ): Promise<{ readonly capturedAtMs: number; readonly orderKey: string } | undefined> {
    const provided = await this.services.getTurnStorageMetadata?.(turnId);
    if (provided) return provided;
    const read = await this.history.readTurn(turnId);
    if (read.state !== 'ready') return undefined;
    const capturedAtMs = Date.parse(read.turn.timestamp);
    if (!Number.isFinite(capturedAtMs)) return undefined;
    return {
      capturedAtMs,
      orderKey: `${capturedAtMs}:${turnId}`,
    };
  }

  subscribeHistory(listener: () => void): () => void {
    const observation = this.history.observe(() => listener());
    void observation.initial.catch(() => {});
    void observation.initialPage?.catch(() => {});
    return observation.unsubscribe;
  }

  applyHistoryAction(action: HistoryAction): Promise<SessionActionResult> {
    return this.services.sessionData.commands.applyHistoryAction(action);
  }

  applyHistoryImport(input: HistoryImportInput): Promise<SessionImportResult> {
    return this.services.sessionData.commands.applyHistoryImport(input);
  }

  applyAcpRuntimeConfigPatch(
    basedOnUserTurnId: string,
    patch: SessionAcpRuntimeConfigPatch
  ): Promise<boolean> {
    return Promise.resolve(this.sessionDoc.applyAcpRuntimeConfigPatch(basedOnUserTurnId, patch));
  }

  applyAcpRuntimeConfigPatchToCurrentSnapshot(
    patch: SessionAcpRuntimeConfigPatch
  ): Promise<boolean> {
    return Promise.resolve(this.sessionDoc.applyAcpRuntimeConfigPatchToCurrentSnapshot(patch));
  }

  replaceEditableTail(input: ReplaceEditableTailInput): Promise<SessionEditableTailResult> {
    return this.services.sessionData.commands.replaceEditableTail(input);
  }

  openAssistantTurn(input: OpenAssistantTurnInput): Promise<void> {
    return this.services.agentWrites.openAssistantTurn(input);
  }

  respondPermission(
    requestId: string,
    outcome: PermissionOutcome,
    options?: { readonly turnId?: string }
  ): Promise<boolean> {
    return this.services.sessionData.commands.respondPermission(requestId, outcome, options);
  }

  readPermissionResponses(
    requestId: string,
    options?: { readonly turnId?: string }
  ): Promise<PermissionOutcome[]> {
    return this.services.readPermissionResponses
      ? this.services.readPermissionResponses(requestId, options)
      : Promise.resolve([]);
  }

  adoptPermissionOutcome(
    requestId: string,
    outcome: PermissionOutcome,
    options?: { readonly turnId?: string }
  ): Promise<boolean> {
    return this.services.adoptPermissionOutcome
      ? this.services.adoptPermissionOutcome(requestId, outcome, options)
      : Promise.resolve(false);
  }

  applyAgentBatch(input: SessionAgentBatchInput): Promise<void> {
    return this.services.agentWrites.applyAgentBatch(input);
  }

  setPlan(entries: readonly SessionPlanEntry[]): Promise<void> {
    return this.services.setPlan(entries);
  }

  appendHistoryTurn(entry: SessionHistoryInput): Promise<void> {
    return this.services.sessionData.commands.appendTurn(entry as unknown as SessionTurn);
  }

  async appendUserTurn(entry: SessionHistoryInput): Promise<void> {
    if (entry.role !== 'user') {
      throw new Error(
        `appendUserTurn requires a user entry, received role "${entry.role}" for ${entry.id}`
      );
    }
    await this.appendHistoryTurn(entry);
    await this.publishUserTurnActivation(entry.id);
  }

  publishUserTurnActivation(userTurnId: string): Promise<void> {
    return this.sessionDoc.publishUserTurnActivation(userTurnId);
  }

  async promoteQueuedTurn(input: QueuePromotionInput): Promise<QueuePromotionResult> {
    const { item, entry, operationId } = input;
    if (operationId !== this.getQueueOperationId(item)) {
      throw new Error(`Queue promotion operation does not match queue row ${item.$cid}`);
    }
    if (entry.role !== 'user' || entry.id.trim().length === 0 || entry.id !== entry.id.trim()) {
      throw new Error('Queue promotion requires a user entry with a stable id');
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
        preparedReceiptError = error;
      }
      await this.appendHistoryTurn(entry);
      if (preparedReceiptError) throw preparedReceiptError;
      await this.setQueuePromotionRecord(operationId, {
        queueCid: item.$cid,
        userTurnId: entry.id,
        state: 'history_accepted',
        updatedAt: Date.now(),
      });
    }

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
    return this.sessionDoc.getMessageQueue();
  }

  peekReadyMessageQueue(): Promise<MessageQueueItem | null> {
    return this.sessionDoc.peekReadyMessageQueue();
  }

  removeMessageQueueItem(cid: string): Promise<void> {
    return this.sessionDoc.removeMessageQueueItem(cid);
  }

  getMetaState(): Promise<SessionMeta | undefined> {
    return this.sessionDoc
      .getMetaState()
      .then((meta) => meta ?? (this.fallbackMeta as SessionMeta));
  }

  getQueuePromotionRecord(operationId: string): Promise<SessionQueuePromotionRecord | undefined> {
    return this.sessionDoc.getQueuePromotionRecord(operationId);
  }

  setQueuePromotionRecord(
    operationId: string,
    record: SessionQueuePromotionRecord | undefined
  ): Promise<void> {
    return this.sessionDoc.setQueuePromotionRecord(operationId, record);
  }

  getSteerTurnStatuses(): Promise<SessionMeta['steerTurnStatuses']> {
    return this.sessionDoc.getSteerTurnStatuses();
  }

  replaceSteerTurnStatuses(statuses: SessionMeta['steerTurnStatuses']): Promise<void> {
    return this.sessionDoc.replaceSteerTurnStatuses(statuses);
  }

  getSteerOperationRecord(operationId: string): Promise<SessionSteerOperationRecord | undefined> {
    return this.sessionDoc.getSteerOperationRecord(operationId);
  }

  getSteerOperationLedger(): Promise<SessionMeta['steerOperationLedger']> {
    return this.sessionDoc.getSteerOperationLedger();
  }

  setSteerOperationRecord(
    operationId: string,
    record: SessionSteerOperationRecord | undefined
  ): Promise<void> {
    return this.sessionDoc.setSteerOperationRecord(operationId, record);
  }

  async flushLocalWrites(): Promise<void> {
    await this.services.flushLocalWrites?.();
    await this.sessionDoc.flushLocalWrites();
  }

  async waitUntilSynced(options?: { timeoutMs?: number }): Promise<boolean> {
    await this.services.flushLocalWrites?.();
    if (this.services.waitUntilSynced) {
      const [historySynced, controlSynced] = await Promise.all([
        this.services.waitUntilSynced(options),
        this.sessionDoc.waitUntilSynced({ ...options, skipRoostHistory: true }),
      ]);
      return historySynced && controlSynced;
    }
    return await this.sessionDoc.waitUntilSynced(options);
  }

  async dispose(): Promise<void> {
    this.autoReadUnsubscribe?.();
    this.autoReadUnsubscribe = undefined;
    if (this.services.dispose) await this.services.dispose();
    else this.services.sessionData.dispose?.();
  }

  getQueueOperationId(item: MessageQueueItem): string {
    return item.operationId ?? `queue:${item.userTurnId?.trim() || item.$cid}`;
  }
}

/**
 * Adapt an owner/service resolver to Lody's existing backend factory shape.
 * Registration remains explicit; importing this module never changes the
 * default Loro selector.
 */
export function createRoostSessionBackendFactory(
  resolveServices: RoostSessionBackendServiceFactory
): SessionBackendFactory {
  return async (sessionDoc, meta) =>
    new RoostSessionBackend(sessionDoc, await resolveServices(sessionDoc, meta), meta);
}
