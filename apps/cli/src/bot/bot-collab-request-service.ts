import { randomUUID } from 'node:crypto';
import {
  BOT_COLLAB_REQUEST_REASON_MAX_CHARS,
  BOT_COLLAB_REQUEST_REPLY_MAX_CHARS,
  BOT_COLLAB_REQUEST_RETENTION_LIMIT,
  SessionStatusFactory,
  buildBotCollabResultWakePrompt,
  createSessionBotMarker,
  findWorkspaceBotBySessionId,
  getServerNow,
  getSessionRoomId,
  getWorkspaceFlockDocId,
  isLoroRepoDocDeleted,
  readSessionBotContextKind,
  readSessionBotId,
  verifyWorkspaceBotOwnership,
  type BotCollabRequestAction,
  type BotCollabRequestDoc,
  type BotCollabResultWakeStatus,
  type BotId,
  type BotWorkItemDoc,
  type MachineId,
  type SessionBotRequestsResponse,
  type SessionId,
  type SessionMeta,
  type WorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import type { BotTriggerTurnOutcomeInput } from '@/automations/connectors/service';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { reportIfWasmFault } from '@/lib/loro/wasm-runtime-health';
import { assistantOutputText } from '@/orchestration/coordinator-model';
import { createSessionBackend } from '@/session/session-backend';
import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';
import { enqueueBotSessionTurn } from './bot-turn-enqueue';
import {
  pruneSettledCollabRequestsInRepo,
  readAllBotCollabRequestsFromRepo,
  readBotCollabRequestByIdFromRepo,
  readBotWorkItemsFromRepo,
  readWorkspaceBotByIdFromRepo,
  readWorkspaceBotsFromRepo,
  writeBotCollabRequestInRepo,
} from './bot-catalog';

const COLLAB_REQUEST_CONTEXT_KEY_PREFIX = 'request:';
const COLLAB_RESULT_WAKE_TURN_PREFIX = 'bot_collab_result:';
const COLLAB_RECEIPT_TURN_PREFIX = 'bot_collab_receipt:';
const COLLAB_RESULT_WAKE_MAX_AGE_MS = 24 * 60 * 60_000;
const MAX_REMEMBERED_WAKE_IDS = 1_000;
const MAX_PRIVATE_DRAFTS = 200;
const MAX_WORK_ITEMS_CONTEXT = 24;
const START_RETRY_MAX_ATTEMPTS = 5;
const START_RETRY_BASE_DELAY_MS = 1_000;
const START_RETRY_MAX_DELAY_MS = 30_000;

type SubscribableFlockLike = {
  subscribe?: (
    listener: (batch?: {
      readonly events?: ReadonlyArray<{ readonly key?: readonly unknown[] }>;
    }) => void
  ) => () => void;
};

const isSettledWakeStatus = (
  status: BotCollabRequestDoc['status']
): status is BotCollabResultWakeStatus =>
  status === 'completed' || status === 'rejected' || status === 'failed';

export interface BotCollabRequestServiceDeps {
  readonly workspaceId: WorkspaceId;
  readonly machineId: MachineId;
  readonly userId: string;
  readonly manager: LoroDocumentManager;
  readonly logger: Logger;
  readonly now?: () => number;
  readonly enqueueSessionCheck?: (sessionId: SessionId) => void;
  readonly resolveUserDisplayName?: (userId: string) => Promise<string | undefined>;
}

const boundText = (raw: string, maxChars: number): string => {
  const trimmed = raw.trim();
  return trimmed.length > maxChars ? trimmed.slice(0, maxChars).trimEnd() : trimmed;
};

const formatCollabRequestPrompt = (args: {
  request: BotCollabRequestDoc;
  workItems: Readonly<Record<string, BotWorkItemDoc>>;
}): string => {
  const { request, workItems } = args;
  const senderLabel = request.fromUserName?.trim() || request.fromUserId;
  const lines: string[] = [];

  const activeWorkItems = Object.values(workItems)
    .filter((item) => item.stage !== 'done' && !item.archivedAt)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_WORK_ITEMS_CONTEXT);

  if (activeWorkItems.length > 0) {
    lines.push('<bot_work_items readonly="true">');
    for (const item of activeWorkItems) {
      const summary = item.summary?.trim() ? ` — ${item.summary.trim()}` : '';
      lines.push(`- [${item.stage}] ${item.title}${summary}`);
    }
    lines.push('</bot_work_items>', '');
  }

  lines.push(
    `<colleague_request from="${senderLabel.replace(/"/g, "'")}" userId="${request.fromUserId}">`,
    request.prompt,
    '</colleague_request>'
  );
  return lines.join('\n');
};

/**
 * Owner-authenticated CLI service for cross-member Bot collaboration requests.
 *
 * Security invariants:
 * - Incoming `pending` requests NEVER wake the owner's model or read owner data.
 * - Every decision (`approve`, `reject`, `read_draft`, `send_draft`, `cancel_draft`)
 *   verifies the authenticated daemon `userId` against both the deterministic `BotId`
 *   ownership encoding and the stored request target.
 * - Approved requests run in a fresh one-shot hidden `collab_request` session that
 *   never includes the owner's private chat history, never mounts owner write MCP
 *   servers, and restricts Lody MCP to read-only lookups.
 * - When `reviewBeforeSend` is enabled, the generated draft text stays private to the
 *   owner's daemon & isolated execution session until `send_draft` explicitly publishes it.
 */
export class BotCollabRequestService {
  private readonly deps: BotCollabRequestServiceDeps;
  private readonly now: () => number;
  private readonly inFlightApprovals = new Set<string>();
  private readonly privateDrafts = new Map<string, string>();
  private readonly wokenResultIds = new Set<string>();
  private readonly inFlightWakes = new Set<string>();
  private readonly inFlightOperations = new Set<Promise<unknown>>();
  private unsubscribeFlock: (() => void) | null = null;
  private startPromise: Promise<void> | null = null;
  private startRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private startRetryAttempts = 0;
  private activeScanPromise: Promise<void> | null = null;
  private disposePromise: Promise<void> | null = null;
  private scanScheduled = false;
  private scanPending = false;
  private started = false;
  private disposed = false;

  constructor(deps: BotCollabRequestServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? getServerNow;
  }

  private trackInFlight<T>(promise: Promise<T>): Promise<T> {
    this.inFlightOperations.add(promise);
    promise.then(
      () => {
        this.inFlightOperations.delete(promise);
      },
      () => {
        this.inFlightOperations.delete(promise);
      }
    );
    return promise;
  }

  private rememberPrivateDraft(requestId: string, replyText: string): void {
    if (!this.privateDrafts.has(requestId) && this.privateDrafts.size >= MAX_PRIVATE_DRAFTS) {
      const oldest = this.privateDrafts.keys().next().value;
      if (oldest !== undefined) this.privateDrafts.delete(oldest);
    }
    this.privateDrafts.set(requestId, replyText);
  }

  private scheduleStartRetry(): void {
    if (
      this.disposed ||
      this.startRetryTimer ||
      this.startRetryAttempts >= START_RETRY_MAX_ATTEMPTS
    ) {
      return;
    }
    const delayMs = Math.min(
      START_RETRY_BASE_DELAY_MS * 2 ** this.startRetryAttempts,
      START_RETRY_MAX_DELAY_MS
    );
    this.startRetryAttempts += 1;
    this.startRetryTimer = setTimeout(() => {
      this.startRetryTimer = null;
      if (this.disposed) return;
      void this.start();
    }, delayMs);
    this.startRetryTimer.unref?.();
  }

  /**
   * Starts observing Workspace Flock for settled outgoing requests marked
   * `wakeOnSettle: true` so the requester's Primary Bot wakes automatically once.
   */
  start(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.started && this.startPromise) return this.startPromise;
    if (this.startRetryTimer) {
      clearTimeout(this.startRetryTimer);
      this.startRetryTimer = null;
    }
    this.started = true;
    const promise = this.attachFlockWatcher()
      .then(() => {
        this.startRetryAttempts = 0;
      })
      .catch((error) => {
        reportIfWasmFault(error);
        if (!this.disposed) {
          this.started = false;
          this.startPromise = null;
          this.scheduleStartRetry();
        }
        this.deps.logger.debug(
          `[bot-collab-request] Failed starting Workspace Flock watcher: ${formatErrorMessage(error)}`
        );
      });
    this.startPromise = promise;
    return promise;
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.started = false;
    this.scanScheduled = false;
    this.scanPending = false;
    if (this.startRetryTimer) {
      clearTimeout(this.startRetryTimer);
      this.startRetryTimer = null;
    }
    try {
      this.unsubscribeFlock?.();
    } catch (error) {
      reportIfWasmFault(error);
    }
    this.unsubscribeFlock = null;
    const pending: Promise<unknown>[] = [...this.inFlightOperations];
    if (this.startPromise) pending.push(this.startPromise);
    if (this.activeScanPromise) pending.push(this.activeScanPromise);
    this.disposePromise = Promise.allSettled(pending).then(() => {
      this.startPromise = null;
      this.inFlightApprovals.clear();
      this.privateDrafts.clear();
      this.wokenResultIds.clear();
      this.inFlightWakes.clear();
    });
    return this.disposePromise;
  }

  /**
   * Scans Workspace Flock for recently settled outgoing requests initiated with
   * `wakeOnSettle: true` and enqueues at most one idempotent factual wake turn on
   * this daemon's Primary Bot session per request.
   */
  scanSettledOutgoingRequests(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.activeScanPromise) {
      this.scanPending = true;
      return this.activeScanPromise;
    }
    const run = (async () => {
      try {
        do {
          this.scanPending = false;
          await this.runSettledOutgoingScanOnce();
        } while (this.scanPending && !this.disposed);
      } catch (error) {
        reportIfWasmFault(error);
        this.deps.logger.debug(
          `[bot-collab-request] Settled-request scan failed: ${formatErrorMessage(error)}`
        );
      } finally {
        this.activeScanPromise = null;
      }
    })();
    this.activeScanPromise = run;
    return run;
  }

  async handleAction(
    sessionId: SessionId,
    action: BotCollabRequestAction
  ): Promise<SessionBotRequestsResponse> {
    if (this.disposed) {
      return {
        type: 'session/bot-requests_response',
        sessionId,
        ok: false,
        error: 'Bot collaboration request service is stopped',
      };
    }

    const toBotId = action.toBotId;
    const requestId = action.requestId;

    try {
      const targetBot = await readWorkspaceBotByIdFromRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        toBotId
      );
      if (!targetBot || targetBot.isArchived) {
        return {
          type: 'session/bot-requests_response',
          sessionId,
          ok: false,
          requestId,
          error: 'Target Bot not found or archived',
        };
      }
      if (!verifyWorkspaceBotOwnership(targetBot, this.deps.workspaceId)) {
        return {
          type: 'session/bot-requests_response',
          sessionId,
          ok: false,
          requestId,
          error: 'Target Bot ownership verification failed',
        };
      }
      if (targetBot.ownerUserId !== this.deps.userId) {
        return {
          type: 'session/bot-requests_response',
          sessionId,
          ok: false,
          requestId,
          error: 'Only the Bot owner can act on incoming collaboration requests',
        };
      }

      const existing = await readBotCollabRequestByIdFromRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        toBotId,
        requestId
      );
      if (!existing || existing.toOwnerUserId !== this.deps.userId) {
        return {
          type: 'session/bot-requests_response',
          sessionId,
          ok: false,
          requestId,
          error: 'Collaboration request not found',
        };
      }

      switch (action.kind) {
        case 'reject':
          return await this.handleReject(sessionId, targetBot, existing, action.reason);
        case 'approve':
          return await this.handleApprove(
            sessionId,
            targetBot,
            existing,
            Boolean(action.reviewBeforeSend)
          );
        case 'read_draft':
          return await this.handleReadDraft(sessionId, existing);
        case 'send_draft':
          return await this.handleSendDraft(sessionId, targetBot, existing, action.replyText);
        case 'cancel_draft':
          return await this.handleCancelDraft(sessionId, targetBot, existing, action.reason);
      }
    } catch (error) {
      return {
        type: 'session/bot-requests_response',
        sessionId,
        ok: false,
        requestId,
        error: formatErrorMessage(error),
      };
    }
  }

  private async handleReject(
    sessionId: SessionId,
    targetBot: WorkspaceBot,
    existing: BotCollabRequestDoc,
    reason?: string
  ): Promise<SessionBotRequestsResponse> {
    if (existing.status !== 'pending') {
      return {
        type: 'session/bot-requests_response',
        sessionId,
        ok: false,
        requestId: existing.id,
        status: existing.status,
        error: `Request is already ${existing.status}`,
      };
    }
    const now = this.now();
    const cleanedReason = reason?.trim()
      ? boundText(reason, BOT_COLLAB_REQUEST_REASON_MAX_CHARS)
      : undefined;
    const updated: BotCollabRequestDoc = {
      ...existing,
      status: 'rejected',
      ...(cleanedReason ? { rejectionReason: cleanedReason } : {}),
      decidedAt: now,
      completedAt: now,
      updatedAt: now,
    };
    await writeBotCollabRequestInRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      existing.toBotId,
      updated
    );
    await this.appendOwnerAuditReceipt(targetBot, updated);
    await pruneSettledCollabRequestsInRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      existing.toBotId,
      BOT_COLLAB_REQUEST_RETENTION_LIMIT
    );
    return {
      type: 'session/bot-requests_response',
      sessionId,
      ok: true,
      requestId: existing.id,
      status: 'rejected',
    };
  }

  private handleApprove(
    sessionId: SessionId,
    targetBot: WorkspaceBot,
    existing: BotCollabRequestDoc,
    reviewBeforeSend: boolean
  ): Promise<SessionBotRequestsResponse> {
    return this.trackInFlight(
      this.handleApproveInner(sessionId, targetBot, existing, reviewBeforeSend)
    );
  }

  private async handleApproveInner(
    sessionId: SessionId,
    targetBot: WorkspaceBot,
    existing: BotCollabRequestDoc,
    reviewBeforeSend: boolean
  ): Promise<SessionBotRequestsResponse> {
    if (existing.status !== 'pending') {
      return {
        type: 'session/bot-requests_response',
        sessionId,
        ok: false,
        requestId: existing.id,
        status: existing.status,
        error: `Request is already ${existing.status}`,
      };
    }
    if (targetBot.machineId !== this.deps.machineId) {
      return {
        type: 'session/bot-requests_response',
        sessionId,
        ok: false,
        requestId: existing.id,
        status: existing.status,
        error: 'Target Bot runs on a different host machine',
      };
    }
    if (this.inFlightApprovals.has(existing.id)) {
      return {
        type: 'session/bot-requests_response',
        sessionId,
        ok: false,
        requestId: existing.id,
        status: 'running',
        error: 'Approval is already in progress',
      };
    }

    this.inFlightApprovals.add(existing.id);
    try {
      const primaryRecord = await this.deps.manager.repo
        .getDocMeta(getSessionRoomId(targetBot.activeSessionId))
        .catch(() => undefined);
      const primaryMeta =
        primaryRecord && !isLoroRepoDocDeleted(primaryRecord)
          ? (primaryRecord.meta as SessionMeta | undefined)
          : undefined;
      const cliType = primaryMeta?.cliType;
      const agentType = primaryMeta?.agentType;
      if (!primaryMeta || !cliType || !agentType) {
        return {
          type: 'session/bot-requests_response',
          sessionId,
          ok: false,
          requestId: existing.id,
          status: existing.status,
          error: 'Bot runtime configuration unavailable on this machine',
        };
      }

      const resolvedFromUserName =
        existing.fromUserName?.trim() ||
        (this.deps.resolveUserDisplayName
          ? await this.deps.resolveUserDisplayName(existing.fromUserId).catch(() => undefined)
          : undefined);
      const effectiveRequest: BotCollabRequestDoc =
        resolvedFromUserName && resolvedFromUserName !== existing.fromUserName
          ? { ...existing, fromUserName: resolvedFromUserName }
          : existing;

      const now = this.now();
      const executionSessionId = randomUUID() as SessionId;
      const contextKey = `${COLLAB_REQUEST_CONTEXT_KEY_PREFIX}${existing.id}`;
      const contextMeta: SessionMeta = {
        id: executionSessionId,
        machineId: this.deps.machineId,
        createdAt: new Date(now).toISOString(),
        userId: this.deps.userId,
        status: SessionStatusFactory.idle(),
        isArchived: false,
        title: `Request from ${effectiveRequest.fromUserName?.trim() || effectiveRequest.fromUserId}`,
        titleSource: 'user',
        cliType,
        agentType,
        ...(primaryMeta.agentConfigId ? { agentConfigId: primaryMeta.agentConfigId } : {}),
        ...(primaryMeta.historyBackend ? { historyBackend: primaryMeta.historyBackend } : {}),
        ...(primaryMeta.project ? { project: primaryMeta.project } : {}),
        ...(primaryMeta.repoFullName ? { repoFullName: primaryMeta.repoFullName } : {}),
        ...(primaryMeta.baseBranch ? { baseBranch: primaryMeta.baseBranch } : {}),
        unreadMessageAt: null,
        bot: createSessionBotMarker({
          botId: targetBot.id,
          contextKind: 'collab_request',
          contextKey,
        }),
      };

      let executionCreated = false;
      let runningWritten = false;
      try {
        await this.deps.manager.repo.upsertDocMeta(
          getSessionRoomId(executionSessionId),
          contextMeta
        );
        executionCreated = true;
        const executionDoc = await this.deps.manager.getOrCreateSessionDoc(executionSessionId);

        const workItems = await readBotWorkItemsFromRepo(
          this.deps.manager.repo,
          this.deps.workspaceId,
          targetBot.id
        );
        const prompt = formatCollabRequestPrompt({ request: effectiveRequest, workItems });

        const runningRow: BotCollabRequestDoc = {
          ...effectiveRequest,
          status: 'running',
          ...(reviewBeforeSend ? { reviewBeforeSend: true } : {}),
          executionSessionId,
          decidedAt: now,
          updatedAt: now,
        };
        await writeBotCollabRequestInRepo(
          this.deps.manager.repo,
          this.deps.workspaceId,
          targetBot.id,
          runningRow
        );
        runningWritten = true;

        await enqueueBotSessionTurn({
          manager: this.deps.manager,
          sessionId: executionSessionId,
          machineId: this.deps.machineId,
          meta: contextMeta,
          doc: executionDoc,
          userId: this.deps.userId,
          prompt,
          operationId: `bot_collab_request:${existing.id}`,
          now,
          historySource: {
            sessionId: targetBot.activeSessionId,
            meta: primaryMeta,
            window: 8,
          },
          overrides: {
            // Never inherit third-party MCP servers or resume owner's private ACP transcript.
            mcpServerIds: [],
            resume: undefined,
          },
          enqueueSessionCheck: this.deps.enqueueSessionCheck,
        });
      } catch (error) {
        reportIfWasmFault(error);
        if (runningWritten) {
          const {
            executionSessionId: _clearedExecId,
            decidedAt: _clearedDecidedAt,
            ...pendingBase
          } = effectiveRequest;
          const reverted: BotCollabRequestDoc = {
            ...pendingBase,
            status: 'pending',
            updatedAt: this.now(),
          };
          await writeBotCollabRequestInRepo(
            this.deps.manager.repo,
            this.deps.workspaceId,
            targetBot.id,
            reverted
          ).catch((revertError) => {
            reportIfWasmFault(revertError);
            this.deps.logger.debug(
              `[bot-collab-request] Failed reverting request ${existing.id} after enqueue failure: ${formatErrorMessage(revertError)}`
            );
          });
        }
        if (executionCreated) {
          await this.archiveExecutionSession(executionSessionId);
        }
        throw error;
      }

      return {
        type: 'session/bot-requests_response',
        sessionId,
        ok: true,
        requestId: existing.id,
        status: 'running',
      };
    } finally {
      this.inFlightApprovals.delete(existing.id);
    }
  }

  private async handleReadDraft(
    sessionId: SessionId,
    existing: BotCollabRequestDoc
  ): Promise<SessionBotRequestsResponse> {
    if (existing.status !== 'draft_ready') {
      return {
        type: 'session/bot-requests_response',
        sessionId,
        ok: false,
        requestId: existing.id,
        status: existing.status,
        error: `No draft is awaiting review (status: ${existing.status})`,
      };
    }
    const cached = this.privateDrafts.get(existing.id);
    if (cached !== undefined) {
      return {
        type: 'session/bot-requests_response',
        sessionId,
        ok: true,
        requestId: existing.id,
        status: 'draft_ready',
        draftReplyText: cached,
      };
    }
    if (existing.executionSessionId) {
      const recovered = await this.readLatestAssistantText(existing.executionSessionId);
      if (recovered) {
        this.rememberPrivateDraft(existing.id, recovered);
        return {
          type: 'session/bot-requests_response',
          sessionId,
          ok: true,
          requestId: existing.id,
          status: 'draft_ready',
          draftReplyText: recovered,
        };
      }
    }
    return {
      type: 'session/bot-requests_response',
      sessionId,
      ok: false,
      requestId: existing.id,
      status: 'draft_ready',
      error: 'Draft reply text unavailable on this machine',
    };
  }

  private async handleSendDraft(
    sessionId: SessionId,
    targetBot: WorkspaceBot,
    existing: BotCollabRequestDoc,
    replyText: string
  ): Promise<SessionBotRequestsResponse> {
    if (existing.status !== 'draft_ready') {
      return {
        type: 'session/bot-requests_response',
        sessionId,
        ok: false,
        requestId: existing.id,
        status: existing.status,
        error: `Request is not waiting for draft confirmation (status: ${existing.status})`,
      };
    }
    const finalReply = boundText(replyText, BOT_COLLAB_REQUEST_REPLY_MAX_CHARS);
    if (!finalReply) {
      return {
        type: 'session/bot-requests_response',
        sessionId,
        ok: false,
        requestId: existing.id,
        status: existing.status,
        error: 'Reply text cannot be empty',
      };
    }
    const now = this.now();
    const completed: BotCollabRequestDoc = {
      ...existing,
      status: 'completed',
      replyText: finalReply,
      completedAt: now,
      updatedAt: now,
    };
    await writeBotCollabRequestInRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      existing.toBotId,
      completed
    );
    this.privateDrafts.delete(existing.id);
    await this.appendOwnerAuditReceipt(targetBot, completed);
    if (existing.executionSessionId) {
      await this.archiveExecutionSession(existing.executionSessionId);
    }
    await pruneSettledCollabRequestsInRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      existing.toBotId,
      BOT_COLLAB_REQUEST_RETENTION_LIMIT
    );
    return {
      type: 'session/bot-requests_response',
      sessionId,
      ok: true,
      requestId: existing.id,
      status: 'completed',
    };
  }

  private async handleCancelDraft(
    sessionId: SessionId,
    targetBot: WorkspaceBot,
    existing: BotCollabRequestDoc,
    reason?: string
  ): Promise<SessionBotRequestsResponse> {
    if (existing.status !== 'draft_ready') {
      return {
        type: 'session/bot-requests_response',
        sessionId,
        ok: false,
        requestId: existing.id,
        status: existing.status,
        error: `Request is not waiting for draft confirmation (status: ${existing.status})`,
      };
    }
    const now = this.now();
    const cleanedReason = reason?.trim()
      ? boundText(reason, BOT_COLLAB_REQUEST_REASON_MAX_CHARS)
      : undefined;
    const rejected: BotCollabRequestDoc = {
      ...existing,
      status: 'rejected',
      ...(cleanedReason ? { rejectionReason: cleanedReason } : {}),
      completedAt: now,
      updatedAt: now,
    };
    await writeBotCollabRequestInRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      existing.toBotId,
      rejected
    );
    this.privateDrafts.delete(existing.id);
    await this.appendOwnerAuditReceipt(targetBot, rejected);
    if (existing.executionSessionId) {
      await this.archiveExecutionSession(existing.executionSessionId);
    }
    await pruneSettledCollabRequestsInRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      existing.toBotId,
      BOT_COLLAB_REQUEST_RETENTION_LIMIT
    );
    return {
      type: 'session/bot-requests_response',
      sessionId,
      ok: true,
      requestId: existing.id,
      status: 'rejected',
    };
  }

  /**
   * Settles a completed/failed isolated `collab_request` turn.
   *
   * - If `reviewBeforeSend` was requested by the owner, keeps the draft private on
   *   this machine and transitions the request to `draft_ready`.
   * - Otherwise publishes the reply directly to Workspace Flock (`completed`) and
   *   archives the one-shot isolated execution session.
   */
  async handleTurnOutcome(input: BotTriggerTurnOutcomeInput): Promise<boolean> {
    if (this.disposed) return false;
    const record = await this.deps.manager.repo
      .getDocMeta(getSessionRoomId(input.sessionId))
      .catch(() => undefined);
    const meta =
      record && !isLoroRepoDocDeleted(record)
        ? (record.meta as SessionMeta | undefined)
        : undefined;
    if (!meta || readSessionBotContextKind(meta) !== 'collab_request') {
      return false;
    }

    const toBotId = readSessionBotId(meta);
    const contextKey = meta.bot?.contextKey;
    if (!toBotId || !contextKey?.startsWith(COLLAB_REQUEST_CONTEXT_KEY_PREFIX)) {
      return false;
    }
    const requestId = contextKey.slice(COLLAB_REQUEST_CONTEXT_KEY_PREFIX.length).trim();
    if (!requestId) return false;

    const existing = await readBotCollabRequestByIdFromRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      toBotId,
      requestId
    );
    if (!existing || existing.status !== 'running' || existing.toOwnerUserId !== this.deps.userId) {
      return false;
    }

    const now = this.now();
    const isFailure = input.outcomeKind === 'failed' || input.outcomeKind === 'unknown';
    const isCancelled = input.outcomeKind === 'cancelled';
    const assistantText = await this.readAssistantTurnText(
      input.sessionId,
      meta,
      input.assistantTurnId ?? `assistant:${input.turnId}`
    );

    if (isFailure || isCancelled || !assistantText) {
      const errorMsg = isCancelled
        ? 'Execution was cancelled'
        : isFailure
          ? 'Bot failed to generate a reply'
          : 'Bot produced an empty reply';
      const failed: BotCollabRequestDoc = {
        ...existing,
        status: 'failed',
        error: errorMsg,
        completedAt: now,
        updatedAt: now,
      };
      await writeBotCollabRequestInRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        toBotId,
        failed
      );
      const targetBot = await readWorkspaceBotByIdFromRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        toBotId
      );
      if (targetBot) {
        await this.appendOwnerAuditReceipt(targetBot, failed);
      }
      await this.archiveExecutionSession(input.sessionId);
      await pruneSettledCollabRequestsInRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        toBotId,
        BOT_COLLAB_REQUEST_RETENTION_LIMIT
      );
      return true;
    }

    const boundedReply = boundText(assistantText, BOT_COLLAB_REQUEST_REPLY_MAX_CHARS);

    if (existing.reviewBeforeSend) {
      // Keep draft strictly private on owner's daemon/session until owner clicks Send!
      this.rememberPrivateDraft(existing.id, boundedReply);
      await writeBotCollabRequestInRepo(this.deps.manager.repo, this.deps.workspaceId, toBotId, {
        ...existing,
        status: 'draft_ready',
        executionSessionId: input.sessionId,
        updatedAt: now,
      });
      return true;
    }

    const completed: BotCollabRequestDoc = {
      ...existing,
      status: 'completed',
      replyText: boundedReply,
      completedAt: now,
      updatedAt: now,
    };
    await writeBotCollabRequestInRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      toBotId,
      completed
    );
    const targetBot = await readWorkspaceBotByIdFromRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      toBotId
    );
    if (targetBot) {
      await this.appendOwnerAuditReceipt(targetBot, completed);
    }
    await this.archiveExecutionSession(input.sessionId);
    await pruneSettledCollabRequestsInRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      toBotId,
      BOT_COLLAB_REQUEST_RETENTION_LIMIT
    );
    return true;
  }

  private async readAssistantTurnText(
    sessionId: SessionId,
    meta: SessionMeta,
    assistantTurnId: string
  ): Promise<string> {
    try {
      const doc = await this.deps.manager.getOrCreateSessionDoc(sessionId);
      const backend = await createSessionBackend(doc, meta);
      const read = await backend.readTurn(assistantTurnId);
      if (read.state === 'ready' && read.turn.role === 'assistant') {
        const direct = assistantOutputText(read.turn)?.trim();
        if (direct) return direct;
      }
      return await this.readLatestAssistantText(sessionId, meta);
    } catch (error) {
      reportIfWasmFault(error);
      this.deps.logger.debug(
        `[bot-collab-request] Failed reading assistant reply for ${sessionId}: ${formatErrorMessage(error)}`
      );
      return '';
    }
  }

  private async readLatestAssistantText(
    sessionId: SessionId,
    providedMeta?: SessionMeta
  ): Promise<string> {
    try {
      let meta = providedMeta;
      if (!meta) {
        const row = await this.deps.manager.repo
          .getDocMeta(getSessionRoomId(sessionId))
          .catch(() => undefined);
        meta =
          row && !isLoroRepoDocDeleted(row) ? (row.meta as SessionMeta | undefined) : undefined;
      }
      if (!meta) return '';
      const doc = await this.deps.manager.getOrCreateSessionDoc(sessionId);
      const backend = await createSessionBackend(doc, meta);
      const count = await backend.readHistoryCount();
      if (count <= 0) return '';
      const rows = await backend.readHistoryDirectory(Math.max(0, count - 6), count);
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const entry = rows[i];
        if (entry?.scalars?.role !== 'assistant' || !entry.turnId) continue;
        const read = await backend.readTurn(entry.turnId);
        if (read.state === 'ready' && read.turn.role === 'assistant') {
          const text = assistantOutputText(read.turn)?.trim();
          if (text) return text;
        }
      }
      return '';
    } catch (error) {
      reportIfWasmFault(error);
      return '';
    }
  }

  private async attachFlockWatcher(): Promise<void> {
    const repo = this.deps.manager.repo;
    if (typeof repo?.openFlockDoc !== 'function') return;
    const handle = await repo.openFlockDoc(getWorkspaceFlockDocId(this.deps.workspaceId));
    if (this.disposed) return;

    const flock = handle.flock as unknown as SubscribableFlockLike | undefined;
    if (typeof flock?.subscribe === 'function' && !this.unsubscribeFlock) {
      const unsubscribe = flock.subscribe((batch) => {
        if (this.disposed) return;
        const events = batch?.events;
        if (
          Array.isArray(events) &&
          events.length > 0 &&
          events.every((event) => Array.isArray(event?.key) && event.key[0] !== 'botRequest')
        ) {
          return;
        }
        this.scheduleSettledScan();
      });
      if (this.disposed) {
        if (typeof unsubscribe === 'function') unsubscribe();
        return;
      }
      if (typeof unsubscribe === 'function') {
        this.unsubscribeFlock = unsubscribe;
      }
    }

    await this.scanSettledOutgoingRequests();
  }

  private scheduleSettledScan(): void {
    if (this.disposed || this.scanScheduled) return;
    this.scanScheduled = true;
    queueMicrotask(() => {
      this.scanScheduled = false;
      if (this.disposed) return;
      void this.scanSettledOutgoingRequests();
    });
  }

  private rememberWokenResult(requestId: string): void {
    if (this.wokenResultIds.has(requestId)) return;
    if (this.wokenResultIds.size >= MAX_REMEMBERED_WAKE_IDS) {
      const oldest = this.wokenResultIds.values().next().value;
      if (oldest !== undefined) this.wokenResultIds.delete(oldest);
    }
    this.wokenResultIds.add(requestId);
  }

  private async runSettledOutgoingScanOnce(): Promise<void> {
    if (this.disposed) return;
    const allRequests = await readAllBotCollabRequestsFromRepo(
      this.deps.manager.repo,
      this.deps.workspaceId
    );
    if (this.disposed || allRequests.length === 0) return;

    const now = this.now();
    const candidates = allRequests.filter((req) => {
      if (req.wakeOnSettle !== true) return false;
      if (req.fromUserId !== this.deps.userId) return false;
      if (!isSettledWakeStatus(req.status)) return false;
      if (this.wokenResultIds.has(req.id) || this.inFlightWakes.has(req.id)) return false;
      const settledAt = req.completedAt ?? req.updatedAt;
      if (!settledAt || now - settledAt > COLLAB_RESULT_WAKE_MAX_AGE_MS) {
        return false;
      }
      return true;
    });
    if (candidates.length === 0) return;

    candidates.sort(
      (a, b) =>
        (a.completedAt ?? a.updatedAt) - (b.completedAt ?? b.updatedAt) || a.id.localeCompare(b.id)
    );

    const bots = await readWorkspaceBotsFromRepo(this.deps.manager.repo, this.deps.workspaceId);
    if (this.disposed || bots.length === 0) return;

    for (const req of candidates) {
      if (this.disposed) return;
      if (!isSettledWakeStatus(req.status)) continue;
      if (this.wokenResultIds.has(req.id) || this.inFlightWakes.has(req.id)) continue;
      const callerBot =
        (req.fromBotId ? bots.find((candidate) => candidate.id === req.fromBotId) : undefined) ??
        findWorkspaceBotBySessionId(bots, req.fromSessionId);
      if (
        !callerBot ||
        callerBot.isArchived ||
        callerBot.kind !== 'primary' ||
        callerBot.ownerUserId !== this.deps.userId ||
        callerBot.machineId !== this.deps.machineId ||
        callerBot.activeSessionId !== req.fromSessionId ||
        !verifyWorkspaceBotOwnership(callerBot, this.deps.workspaceId)
      ) {
        continue;
      }
      await this.enqueueSettledResultWake(req, req.status);
    }
  }

  private enqueueSettledResultWake(
    req: BotCollabRequestDoc,
    status: BotCollabResultWakeStatus
  ): Promise<void> {
    return this.trackInFlight(this.enqueueSettledResultWakeInner(req, status));
  }

  private async enqueueSettledResultWakeInner(
    req: BotCollabRequestDoc,
    status: BotCollabResultWakeStatus
  ): Promise<void> {
    this.inFlightWakes.add(req.id);
    try {
      const record = await this.deps.manager.repo
        .getDocMeta(getSessionRoomId(req.fromSessionId))
        .catch(() => undefined);
      const primaryMeta =
        record && !isLoroRepoDocDeleted(record)
          ? (record.meta as SessionMeta | undefined)
          : undefined;
      const cliType = primaryMeta?.cliType;
      const agentType = primaryMeta?.agentType;
      if (!primaryMeta || primaryMeta.machineId !== this.deps.machineId || !cliType || !agentType) {
        return;
      }

      const wakeUserTurnId = `${COLLAB_RESULT_WAKE_TURN_PREFIX}${req.id}`;
      const operationId = wakeUserTurnId;
      const doc = await this.deps.manager.getOrCreateSessionDoc(req.fromSessionId);
      if (this.disposed) return;

      const queued = (await doc.getDocState())?.mq ?? [];
      if (
        queued.some(
          (entry) => entry.userTurnId === wakeUserTurnId || entry.operationId === operationId
        )
      ) {
        this.rememberWokenResult(req.id);
        return;
      }

      const backend = await createSessionBackend(doc, primaryMeta);
      const existingTurn = await backend.readTurn(wakeUserTurnId);
      if (existingTurn.state === 'ready' || existingTurn.state === 'invalid') {
        this.rememberWokenResult(req.id);
        return;
      }
      if (existingTurn.state !== 'missing') {
        // Leave `wokenResultIds` clear while storage is unavailable so a later scan can retry.
        return;
      }

      const toOwnerName =
        req.toOwnerName?.trim() ||
        (this.deps.resolveUserDisplayName
          ? await this.deps.resolveUserDisplayName(req.toOwnerUserId).catch(() => undefined)
          : undefined);
      const prompt = buildBotCollabResultWakePrompt({
        requestId: req.id,
        toBotId: req.toBotId,
        toBotName: req.toBotName,
        toOwnerUserId: req.toOwnerUserId,
        ...(toOwnerName?.trim() ? { toOwnerName: toOwnerName.trim() } : {}),
        status,
        prompt: req.prompt,
        ...(req.replyText ? { replyText: req.replyText } : {}),
        ...(req.rejectionReason ? { rejectionReason: req.rejectionReason } : {}),
        ...(req.error ? { error: req.error } : {}),
      });

      await enqueueBotSessionTurn({
        manager: this.deps.manager,
        sessionId: req.fromSessionId,
        machineId: this.deps.machineId,
        meta: primaryMeta,
        doc,
        userId: this.deps.userId,
        prompt,
        operationId,
        userTurnId: wakeUserTurnId,
        now: this.now(),
        historySource: {
          sessionId: req.fromSessionId,
          meta: primaryMeta,
          doc,
          backend,
          window: 12,
        },
        isAborted: () => this.disposed,
        onEnqueued: () => this.rememberWokenResult(req.id),
        enqueueSessionCheck: this.deps.enqueueSessionCheck,
      });
    } catch (error) {
      reportIfWasmFault(error);
      this.deps.logger.debug(
        `[bot-collab-request] Failed enqueueing result wake for ${req.id}: ${formatErrorMessage(error)}`
      );
    } finally {
      this.inFlightWakes.delete(req.id);
    }
  }

  /**
   * Appends a read-only audit receipt card into the target Bot's home session so
   * the owner can always inspect the exact prompt and outcome (without waking
   * the owner's model or pushing to `mq`).
   */
  private async appendOwnerAuditReceipt(
    targetBot: WorkspaceBot,
    settled: BotCollabRequestDoc
  ): Promise<void> {
    if (
      targetBot.id !== settled.toBotId ||
      targetBot.ownerUserId !== settled.toOwnerUserId ||
      targetBot.ownerUserId !== this.deps.userId
    ) {
      return;
    }
    try {
      const record = await this.deps.manager.repo
        .getDocMeta(getSessionRoomId(targetBot.activeSessionId))
        .catch(() => undefined);
      const primaryMeta =
        record && !isLoroRepoDocDeleted(record)
          ? (record.meta as SessionMeta | undefined)
          : undefined;
      if (!primaryMeta) return;

      const fromUserName =
        settled.fromUserName?.trim() ||
        (this.deps.resolveUserDisplayName
          ? await this.deps.resolveUserDisplayName(settled.fromUserId).catch(() => undefined)
          : undefined);
      const settledAt = settled.completedAt ?? settled.updatedAt;
      const doc = await this.deps.manager.getOrCreateSessionDoc(targetBot.activeSessionId);
      const backend = await createSessionBackend(doc, primaryMeta);
      await backend.applyHistoryAction({
        kind: 'upsert-turn',
        turn: {
          id: `${COLLAB_RECEIPT_TURN_PREFIX}${settled.id}`,
          role: 'assistant',
          timestamp: new Date(settledAt).toISOString(),
          fileDiff: [],
          items: [
            {
              type: 'system_notice',
              name: 'bot_collab_request',
              meta: {
                direction: 'incoming',
                requestId: settled.id,
                toBotId: settled.toBotId,
                toBotName: settled.toBotName,
                toOwnerUserId: settled.toOwnerUserId,
                ...(settled.toOwnerName ? { toOwnerName: settled.toOwnerName } : {}),
                fromUserId: settled.fromUserId,
                ...(fromUserName?.trim() ? { fromUserName: fromUserName.trim() } : {}),
                prompt: settled.prompt,
                status: settled.status,
                ...(settled.replyText ? { replyText: settled.replyText } : {}),
                ...(settled.rejectionReason ? { rejectionReason: settled.rejectionReason } : {}),
                ...(settled.error ? { error: settled.error } : {}),
                createdAt: settledAt,
              },
            },
          ],
        },
      });
    } catch (error) {
      reportIfWasmFault(error);
      this.deps.logger.debug(
        `[bot-collab-request] Failed writing owner audit receipt for ${settled.id}: ${formatErrorMessage(error)}`
      );
    }
  }

  private async archiveExecutionSession(sessionId: SessionId): Promise<void> {
    try {
      await this.deps.manager.repo.upsertDocMeta(getSessionRoomId(sessionId), {
        isArchived: true,
      } as Partial<SessionMeta>);
    } catch (error) {
      reportIfWasmFault(error);
      this.deps.logger.debug(
        `[bot-collab-request] Failed archiving isolated execution session ${sessionId}: ${formatErrorMessage(error)}`
      );
    }
  }
}
