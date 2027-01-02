import { randomUUID } from 'node:crypto';
import {
  BOT_COLLAB_REQUEST_DRAFT_MAX_CHARS,
  BOT_COLLAB_REQUEST_REPLY_MAX_CHARS,
  BOT_COLLAB_REQUEST_RETENTION_LIMIT,
  SessionStatusFactory,
  buildBotCollabNoticeMeta,
  buildBotCollabResultWakePrompt,
  createAgentInboxCardDoc,
  createSessionBotMarker,
  derivePrimaryBotId,
  escapeXmlTagNames,
  excerptBotCollabText,
  getBotRequestsFlockDocId,
  getServerNow,
  getSessionRoomId,
  getWorkspaceFlockDocId,
  isLodyMemoryBinding,
  isLoroRepoDocDeleted,
  isTerminalBotCollabRequestStatus,
  listBotCollabContextMessages,
  mergeBotCollabRequests,
  normalizeBotInboxCardDoc,
  pickBotCollabRequestBase,
  readSessionBotContextKind,
  readSessionBotId,
  resolveBotCollabRequestKind,
  verifyWorkspaceBot,
  type BotCollabActionErrorCode,
  type BotCollabContextMessage,
  type BotCollabFailureCode,
  type BotCollabFileAttachment,
  type BotCollabRequestAction,
  type BotCollabRequestDoc,
  type BotCollabResultWakeStatus,
  type BotId,
  type BotWorkItemDoc,
  type MachineId,
  type SessionBotRequestsResponse,
  type SessionId,
  type SessionMeta,
  type VerifiedWorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import type { BotTriggerTurnOutcomeInput } from '@/automations/connectors/service';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { getAliveDocMeta } from '@/lib/loro/repo-existence';
import { reportIfWasmFault } from '@/lib/loro/wasm-runtime-health';
import { assistantOutputText } from '@/orchestration/coordinator-model';
import { createSessionBackend } from '@/session/session-backend';
import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';
import type { BotCollabAttachmentPort } from './bot-collab-attachments';
import { escapeXmlAttr } from './bot-text-utils';
import { enqueueBotSessionTurn } from './bot-turn-enqueue';
import {
  isBotRuntimeAgentAllowed,
  pruneSettledCollabRequestsInRepo,
  readAllBotCollabRequestsFromRepo,
  readBotCollabHistoryFromRepo,
  readBotCollabRequestByIdFromRepo,
  readBotInboxCardsFromRepo,
  readBotWorkItemsFromRepo,
  readVerifiedWorkspaceBotsFromRepo,
  readWorkspaceBotByIdFromRepo,
  readWorkspaceBotByIdStrict,
  saveBotCollabHistoryInRepo,
  syncBotRequestsFlock,
  upsertBotInboxCardInRepo,
  watchFlockKeyPrefix,
  writeBotCollabRequestInRepo,
  type FlockPrefixWatcher,
} from './bot-catalog';

const COLLAB_REQUEST_CONTEXT_KEY_PREFIX = 'request:';
const COLLAB_RESULT_WAKE_TURN_PREFIX = 'bot_collab_result:';
const COLLAB_RECEIPT_TURN_PREFIX = 'bot_collab_receipt:';
const COLLAB_RESULT_WAKE_MAX_AGE_MS = 24 * 60 * 60_000;
const MAX_REMEMBERED_WAKE_IDS = 1_000;
const MAX_PRIVATE_DRAFTS = 200;
const MAX_WORK_ITEMS_CONTEXT = 24;
/** Offline, a decision waits this long for a withdrawal before the local state decides. */
const DECISION_SYNC_TIMEOUT_MS = 3_000;
const START_RETRY_MAX_ATTEMPTS = 5;
const START_RETRY_BASE_DELAY_MS = 1_000;
const START_RETRY_MAX_DELAY_MS = 30_000;

type SettledWakeCollabRequest = Extract<BotCollabRequestDoc, { status: BotCollabResultWakeStatus }>;

type PendingRequest = Extract<BotCollabRequestDoc, { status: 'pending' }>;
type RunningRequest = Extract<BotCollabRequestDoc, { status: 'running' }>;
type DraftRequest = Extract<BotCollabRequestDoc, { status: 'draft_ready' }>;

/** How a request ends on the owner's side; everything else about a settled row follows from it. */
type RequestOutcome =
  | {
      readonly status: 'completed';
      readonly replyText?: string;
      readonly replyFile?: BotCollabFileAttachment;
      readonly repliedByOwner?: true;
    }
  | { readonly status: 'rejected'; readonly rejectionReason?: string }
  | {
      readonly status: 'failed';
      readonly error: string;
      readonly errorCode: BotCollabFailureCode;
    };

type ActionResult = Omit<SessionBotRequestsResponse, 'type' | 'sessionId'>;

const isSettledWakeRequest = (req: BotCollabRequestDoc): req is SettledWakeCollabRequest =>
  req.status === 'completed' || req.status === 'rejected' || req.status === 'failed';

interface BotCollabRequestServiceDeps {
  readonly workspaceId: WorkspaceId;
  readonly machineId: MachineId;
  readonly userId: string;
  readonly manager: LoroDocumentManager;
  readonly logger: Logger;
  readonly now?: () => number;
  readonly enqueueSessionCheck?: (sessionId: SessionId) => void;
  readonly resolveUserDisplayName?: (userId: string) => Promise<string | undefined>;
  /** Absent in encrypted workspaces, where a request cannot carry a file key yet. */
  readonly attachments?: BotCollabAttachmentPort;
}

const COLLAB_PROMPT_TAG_RE =
  /<(\/?)(bot_work_items|earlier_conversation|colleague_request|owner_note|message)\b/gi;
/** An earlier message is context, so a long one is handed over as its marked opening. */
const CONTEXT_MESSAGE_MAX_CHARS = 2_000;

const rejected = (reason: string | undefined): RequestOutcome => {
  const rejectionReason = reason?.trim();
  return { status: 'rejected', ...(rejectionReason ? { rejectionReason } : {}) };
};

const formatCollabRequestPrompt = (args: {
  request: BotCollabRequestDoc;
  workItems: Readonly<Record<string, BotWorkItemDoc>>;
  earlier: readonly BotCollabContextMessage[];
  ownerNote?: string;
}): string => {
  const { request, workItems, earlier, ownerNote } = args;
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

  if (earlier.length > 0) {
    lines.push('<earlier_conversation readonly="true">');
    for (const message of earlier) {
      const text =
        message.text.length > CONTEXT_MESSAGE_MAX_CHARS
          ? `${message.text.slice(0, CONTEXT_MESSAGE_MAX_CHARS)}… [shortened]`
          : message.text;
      const from = message.name?.trim() || message.userId;
      lines.push(
        `<message from="${escapeXmlAttr(from)}"${message.byAssistant ? ' via="assistant"' : ''}>`,
        escapeXmlTagNames(text, COLLAB_PROMPT_TAG_RE),
        '</message>'
      );
    }
    lines.push('</earlier_conversation>', '');
  }

  lines.push(
    `<colleague_request from="${escapeXmlAttr(senderLabel)}" userId="${escapeXmlAttr(request.fromUserId)}">`,
    escapeXmlTagNames(request.prompt, COLLAB_PROMPT_TAG_RE),
    ...(request.promptFileId
      ? ['(This is the opening of a longer message; the attached text file holds all of it.)']
      : []),
    '</colleague_request>'
  );
  if (ownerNote) {
    lines.push(
      '',
      '<owner_note>',
      escapeXmlTagNames(ownerNote, COLLAB_PROMPT_TAG_RE),
      '</owner_note>'
    );
  }
  return lines.join('\n');
};

/**
 * Owner-authenticated CLI service for cross-member Bot collaboration requests.
 *
 * Security invariants:
 * - Incoming `pending` requests NEVER wake the owner's model or read owner data.
 * - Every decision (`approve`, `reply`, `reject`, `read_draft`, `send_draft`, `cancel_draft`)
 *   verifies the authenticated daemon `userId` against both the deterministic `BotId`
 *   ownership encoding and the stored request target.
 * - Approved requests run in a fresh one-shot hidden `collab_request` session that
 *   never includes the owner's private chat history, never mounts owner write MCP
 *   servers, and restricts Lody MCP to read-only lookups.
 * - When `reviewBeforeSend` is enabled, the generated draft text stays private to the
 *   owner's daemon & isolated execution session until `send_draft` explicitly publishes it.
 * - `runAction` alone admits a decision: it matches the action to the request's kind and
 *   status, so each handler receives a request already narrowed to the state it needs.
 * - `settle` alone ends a request. It writes the shared row, drops the private draft,
 *   keeps both the receipt and the saved copy, and archives the isolated run.
 */
export class BotCollabRequestService {
  private readonly deps: BotCollabRequestServiceDeps;
  private readonly now: () => number;
  private readonly actionTails = new Map<string, Promise<unknown>>();
  private readonly privateDrafts = new Map<string, string>();
  private readonly wokenResultIds = new Set<string>();
  private readonly inFlightWakes = new Set<string>();
  private readonly inFlightOperations = new Set<Promise<unknown>>();
  private requestsWatcher: FlockPrefixWatcher | null = null;
  private workspaceBotsWatcher: FlockPrefixWatcher | null = null;
  private startPromise: Promise<void> | null = null;
  private startRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private startRetryAttempts = 0;
  private activeScanPromise: Promise<void> | null = null;
  private activeReconcilePromise: Promise<void> | null = null;
  private disposePromise: Promise<void> | null = null;
  private scanPending = false;
  private reconcilePending = false;
  private started = false;
  private disposed = false;

  constructor(deps: BotCollabRequestServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? getServerNow;
  }

  private refuse(
    request: BotCollabRequestDoc,
    error: string,
    code?: BotCollabActionErrorCode
  ): ActionResult {
    return {
      ok: false,
      requestId: request.id,
      status: request.status,
      ...(code ? { code } : {}),
      error,
    };
  }

  /** A decision someone already made on another device, or a message the sender took back. */
  private refuseSettled(request: BotCollabRequestDoc): ActionResult {
    return this.refuse(
      request,
      `Request is already ${request.status}`,
      request.status === 'cancelled' ? 'withdrawn' : 'already_handled'
    );
  }

  private readRequest(toBotId: BotId, requestId: string): Promise<BotCollabRequestDoc | null> {
    return readBotCollabRequestByIdFromRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      toBotId,
      requestId
    );
  }

  private async writeRequest(request: BotCollabRequestDoc): Promise<void> {
    await writeBotCollabRequestInRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      request.toBotId,
      request
    );
  }

  /**
   * Text that fits stays inline; longer text travels in full as a file beside its opening.
   * Returns `null` when no file can be shared, so the caller keeps the text instead of cutting it.
   */
  private async prepareReply(
    text: string,
    storageSessionId: SessionId
  ): Promise<Extract<RequestOutcome, { status: 'completed' }> | null> {
    if (text.length <= BOT_COLLAB_REQUEST_REPLY_MAX_CHARS) {
      return { status: 'completed', replyText: text };
    }
    if (!this.deps.attachments) return null;
    try {
      const replyFile = await this.deps.attachments.uploadText({
        sessionId: storageSessionId,
        fileName: 'reply.md',
        text,
      });
      return { status: 'completed', replyText: excerptBotCollabText(text), replyFile };
    } catch (error) {
      this.deps.logger.debug(
        `[bot-collab-request] Failed uploading a long reply: ${formatErrorMessage(error)}`
      );
      return null;
    }
  }

  /** Saves this person's own copy of settled requests before the shared rows expire. */
  private async saveHistory(requests: readonly BotCollabRequestDoc[]): Promise<void> {
    if (requests.length === 0) return;
    try {
      await saveBotCollabHistoryInRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        derivePrimaryBotId(this.deps.workspaceId, this.deps.userId),
        requests
      );
    } catch (error) {
      reportIfWasmFault(error);
      this.deps.logger.debug(
        `[bot-collab-request] Failed saving conversation history: ${formatErrorMessage(error)}`
      );
    }
  }

  private async readEarlierMessages(
    request: BotCollabRequestDoc
  ): Promise<BotCollabContextMessage[]> {
    const { repo } = this.deps.manager;
    const [live, saved] = await Promise.all([
      readAllBotCollabRequestsFromRepo(repo, this.deps.workspaceId),
      readBotCollabHistoryFromRepo(
        repo,
        this.deps.workspaceId,
        derivePrimaryBotId(this.deps.workspaceId, this.deps.userId)
      ),
    ]);
    return listBotCollabContextMessages(mergeBotCollabRequests(live, saved), request);
  }

  private async readSessionMeta(sessionId: SessionId): Promise<SessionMeta | undefined> {
    return await getAliveDocMeta<SessionMeta>(this.deps.manager, getSessionRoomId(sessionId)).catch(
      () => undefined
    );
  }

  private async resolveDisplayName(
    existing: string | undefined,
    userId: string
  ): Promise<string | undefined> {
    const trimmed = existing?.trim();
    if (trimmed) return trimmed;
    const resolved = this.deps.resolveUserDisplayName
      ? await this.deps.resolveUserDisplayName(userId).catch(() => undefined)
      : undefined;
    return resolved?.trim() || undefined;
  }

  private async settle(
    request: PendingRequest | RunningRequest | DraftRequest,
    outcome: RequestOutcome
  ): Promise<ActionResult> {
    const now = this.now();
    const executionSessionId =
      request.status === 'pending' ? undefined : request.executionSessionId;
    const settled: SettledWakeCollabRequest = {
      ...pickBotCollabRequestBase(request),
      ...outcome,
      ...(executionSessionId ? { executionSessionId } : {}),
      decidedAt: request.status === 'pending' ? now : request.decidedAt,
      completedAt: now,
      updatedAt: now,
    };
    await this.writeRequest(settled);
    this.privateDrafts.delete(settled.id);
    await this.appendOwnerAuditReceipt(settled);
    await this.saveHistory([settled]);
    if (executionSessionId) await this.archiveExecutionSession(executionSessionId);
    await pruneSettledCollabRequestsInRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      settled.toBotId,
      BOT_COLLAB_REQUEST_RETENTION_LIMIT,
      this.now()
    );
    return { ok: true, requestId: settled.id, status: settled.status };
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
    this.scanPending = false;
    this.reconcilePending = false;
    if (this.startRetryTimer) {
      clearTimeout(this.startRetryTimer);
      this.startRetryTimer = null;
    }
    this.requestsWatcher?.dispose();
    this.requestsWatcher = null;
    this.workspaceBotsWatcher?.dispose();
    this.workspaceBotsWatcher = null;
    const pending: Promise<unknown>[] = [...this.inFlightOperations];
    if (this.startPromise) pending.push(this.startPromise);
    if (this.activeReconcilePromise) pending.push(this.activeReconcilePromise);
    if (this.activeScanPromise) pending.push(this.activeScanPromise);
    this.disposePromise = Promise.allSettled(pending).then(() => {
      this.startPromise = null;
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
    // The owner can decide from several devices at once; each request takes one decision at a time.
    const previous = this.actionTails.get(action.requestId) ?? Promise.resolve();
    const run = this.trackInFlight(
      previous
        .then(() => this.runAction(action))
        // A failure becomes a refusal, so the next decision in line still runs.
        .catch((error: unknown): ActionResult => {
          reportIfWasmFault(error);
          return { ok: false, requestId: action.requestId, error: formatErrorMessage(error) };
        })
    );
    this.actionTails.set(action.requestId, run);
    const result = await run;
    if (this.actionTails.get(action.requestId) === run) {
      this.actionTails.delete(action.requestId);
    }
    void this.syncIncomingInboxCards();
    return { type: 'session/bot-requests_response', sessionId, ...result };
  }

  private async runAction(action: BotCollabRequestAction): Promise<ActionResult> {
    if (this.disposed) {
      return { ok: false, error: 'Bot collaboration request service is stopped' };
    }
    const { toBotId, requestId } = action;
    const rawTargetBot = await readWorkspaceBotByIdFromRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      toBotId
    );
    if (!rawTargetBot || rawTargetBot.isArchived) {
      return {
        ok: false,
        requestId,
        code: 'not_found',
        error: 'Target Bot not found or archived',
      };
    }
    const targetBot = verifyWorkspaceBot(rawTargetBot, this.deps.workspaceId);
    if (!targetBot) {
      return { ok: false, requestId, error: 'Target Bot ownership verification failed' };
    }
    if (targetBot.ownerUserId !== this.deps.userId) {
      return {
        ok: false,
        requestId,
        code: 'not_owner',
        error: 'Only the Bot owner can act on incoming collaboration requests',
      };
    }

    if (this.started && !this.requestsWatcher) void this.reconcileRequestsWatcher();

    let request = await this.readRequest(toBotId, requestId);
    const answersPending =
      request?.status === 'pending' && (action.kind === 'approve' || action.kind === 'reply');
    if (!request || answersPending) {
      // Fetch a request this machine has not seen, or a withdrawal of one it has.
      try {
        await syncBotRequestsFlock(
          this.deps.manager,
          this.deps.workspaceId,
          `bot-collab-request-${action.kind}`,
          request ? DECISION_SYNC_TIMEOUT_MS : undefined
        );
      } catch (error) {
        reportIfWasmFault(error);
        if (!request) {
          this.deps.logger.debug(
            `[bot-collab-request] On-demand sync of {workspaceId}:br failed for ${requestId}: ${formatErrorMessage(error)}`
          );
          return {
            ok: false,
            requestId,
            code: 'sync_failed',
            error: 'Unable to sync collaboration request right now. Please try again.',
          };
        }
      }
      request = (await this.readRequest(toBotId, requestId)) ?? request;
    }
    if (!request || request.toOwnerUserId !== this.deps.userId) {
      return {
        ok: false,
        requestId,
        code: 'not_found',
        error: 'Collaboration request not found',
      };
    }

    if (
      action.kind === 'read_draft' ||
      action.kind === 'send_draft' ||
      action.kind === 'cancel_draft'
    ) {
      if (request.status !== 'draft_ready') return this.refuseSettled(request);
      switch (action.kind) {
        case 'read_draft':
          return await this.readDraft(request);
        case 'send_draft':
          return await this.sendDraft(request, action.replyText);
        case 'cancel_draft':
          return await this.settle(request, rejected(action.reason));
      }
    }

    const isNotify = resolveBotCollabRequestKind(request) === 'notify';
    if (isNotify !== (action.kind === 'acknowledge')) {
      return this.refuse(
        request,
        isNotify
          ? 'Notifications can only be acknowledged'
          : 'Only notifications can be acknowledged'
      );
    }
    if (request.status !== 'pending') return this.refuseSettled(request);
    switch (action.kind) {
      case 'acknowledge': {
        const replyText = action.replyText?.trim();
        return await this.settle(request, {
          status: 'completed',
          ...(replyText ? { replyText } : {}),
        });
      }
      case 'reply':
        return await this.settle(request, {
          status: 'completed',
          replyText: action.replyText,
          repliedByOwner: true,
        });
      case 'reject':
        return await this.settle(request, rejected(action.reason));
      case 'approve':
        return await this.approve(targetBot, request, action);
    }
  }

  private async approve(
    targetBot: VerifiedWorkspaceBot,
    request: PendingRequest,
    action: Extract<BotCollabRequestAction, { kind: 'approve' }>
  ): Promise<ActionResult> {
    if (targetBot.machineId !== this.deps.machineId) {
      return this.refuse(request, 'Target Bot runs on a different host machine', 'wrong_host');
    }
    const primaryMeta = await this.readSessionMeta(targetBot.activeSessionId);
    const cliType = primaryMeta?.cliType;
    const agentType = primaryMeta?.agentType;
    if (!primaryMeta || !cliType || !agentType || !isBotRuntimeAgentAllowed(primaryMeta)) {
      return this.refuse(
        request,
        primaryMeta && cliType && agentType
          ? '[BOT_AGENT_UNSUPPORTED] This agent does not support Bot conversations (ACP systemPrompt is required). Choose an agent that supports system prompts.'
          : 'Bot runtime configuration unavailable on this machine',
        'runtime_unavailable'
      );
    }

    const attachments = request.attachments ?? [];
    if (attachments.length > 0) {
      const port = this.deps.attachments;
      const readable = port
        ? await Promise.all(attachments.map((item) => port.isReadable(item).catch(() => false)))
        : [false];
      if (readable.includes(false)) {
        return this.refuse(
          request,
          'An attachment of this request cannot be opened on this machine',
          'attachment_unavailable'
        );
      }
    }

    const fromUserName = await this.resolveDisplayName(request.fromUserName, request.fromUserId);
    const named = fromUserName ? { ...request, fromUserName } : request;

    const now = this.now();
    const executionSessionId = randomUUID() as SessionId;
    const contextKey = `${COLLAB_REQUEST_CONTEXT_KEY_PREFIX}${request.id}`;
    const contextMeta: SessionMeta = {
      id: executionSessionId,
      machineId: this.deps.machineId,
      createdAt: new Date(now).toISOString(),
      userId: this.deps.userId,
      status: SessionStatusFactory.idle(),
      isArchived: false,
      title: `Request from ${named.fromUserName?.trim() || named.fromUserId}`,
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
      await this.deps.manager.repo.upsertDocMeta(getSessionRoomId(executionSessionId), contextMeta);
      executionCreated = true;
      const executionDoc = await this.deps.manager.getOrCreateSessionDoc(executionSessionId);

      const workItems = await readBotWorkItemsFromRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        targetBot.id
      );
      const earlier = await this.readEarlierMessages(named);
      const prompt = formatCollabRequestPrompt({
        request: named,
        workItems,
        earlier,
        ...(action.ownerNote ? { ownerNote: action.ownerNote } : {}),
      });

      await this.writeRequest({
        ...pickBotCollabRequestBase(named),
        status: 'running',
        ...(action.reviewBeforeSend ? { reviewBeforeSend: true } : {}),
        executionSessionId,
        decidedAt: now,
        updatedAt: now,
      });
      runningWritten = true;

      await enqueueBotSessionTurn({
        manager: this.deps.manager,
        workspaceId: this.deps.workspaceId,
        bot: targetBot,
        sessionId: executionSessionId,
        machineId: this.deps.machineId,
        meta: contextMeta,
        doc: executionDoc,
        userId: this.deps.userId,
        prompt,
        attachments,
        operationId: `bot_collab_request:${request.id}`,
        now,
        overrides: {
          mcpServerIds: [],
          resume: undefined,
          memory: isLodyMemoryBinding(targetBot.memory) ? targetBot.memory : undefined,
        },
        enqueueSessionCheck: this.deps.enqueueSessionCheck,
      });
    } catch (error) {
      reportIfWasmFault(error);
      if (runningWritten) {
        await this.writeRequest({
          ...pickBotCollabRequestBase(named),
          status: 'pending',
          updatedAt: this.now(),
        }).catch((revertError) => {
          reportIfWasmFault(revertError);
          this.deps.logger.debug(
            `[bot-collab-request] Failed reverting request ${request.id} after enqueue failure: ${formatErrorMessage(revertError)}`
          );
        });
      }
      if (executionCreated) {
        await this.archiveExecutionSession(executionSessionId);
      }
      throw error;
    }

    return { ok: true, requestId: request.id, status: 'running' };
  }

  private async loadDraft(request: DraftRequest): Promise<string | undefined> {
    const cached = this.privateDrafts.get(request.id);
    if (cached !== undefined) return cached;
    const recovered = await this.readLatestAssistantText(request.executionSessionId);
    if (!recovered) return undefined;
    this.rememberPrivateDraft(request.id, recovered);
    return recovered;
  }

  private async readDraft(request: DraftRequest): Promise<ActionResult> {
    const draft = await this.loadDraft(request);
    if (draft === undefined) {
      return this.refuse(
        request,
        'Draft reply text unavailable on this machine',
        'draft_unavailable'
      );
    }
    const truncated = draft.length > BOT_COLLAB_REQUEST_DRAFT_MAX_CHARS;
    return {
      ok: true,
      requestId: request.id,
      status: 'draft_ready',
      draftReplyText: truncated ? draft.slice(0, BOT_COLLAB_REQUEST_DRAFT_MAX_CHARS) : draft,
      ...(truncated ? { draftTruncated: true } : {}),
    };
  }

  private async sendDraft(
    request: DraftRequest,
    editedText: string | undefined
  ): Promise<ActionResult> {
    const text = (editedText ?? (await this.loadDraft(request)))?.trim();
    if (!text) {
      return this.refuse(
        request,
        'Draft reply text unavailable on this machine',
        'draft_unavailable'
      );
    }
    const reply = await this.prepareReply(text, request.executionSessionId);
    if (!reply) {
      return this.refuse(
        request,
        `Reply is longer than ${BOT_COLLAB_REQUEST_REPLY_MAX_CHARS} characters and could not be shared as a file`,
        'reply_too_long'
      );
    }
    return await this.settle(request, reply);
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
    const meta = await this.readSessionMeta(input.sessionId);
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

    const request = await this.readRequest(toBotId, requestId);
    if (
      request?.status !== 'running' ||
      request.executionSessionId !== input.sessionId ||
      request.toOwnerUserId !== this.deps.userId
    ) {
      return false;
    }

    if (input.outcomeKind === 'cancelled') {
      await this.settle(request, {
        status: 'failed',
        error: 'Execution was cancelled',
        errorCode: 'cancelled',
      });
      return true;
    }
    if (input.outcomeKind !== 'succeeded') {
      await this.settle(request, {
        status: 'failed',
        error: 'Bot failed to generate a reply',
        errorCode: 'generation_failed',
      });
      return true;
    }
    const assistantText = await this.readAssistantTurnText(
      input.sessionId,
      meta,
      input.assistantTurnId ?? `assistant:${input.turnId}`
    );
    if (!assistantText) {
      await this.settle(request, {
        status: 'failed',
        error: 'Bot produced an empty reply',
        errorCode: 'empty_reply',
      });
      return true;
    }

    // A reply that cannot be delivered whole waits for the owner instead of being cut.
    const reply = request.reviewBeforeSend
      ? null
      : await this.prepareReply(assistantText, input.sessionId);
    if (reply) {
      await this.settle(request, reply);
      return true;
    }
    this.rememberPrivateDraft(request.id, assistantText);
    await this.writeRequest({
      ...pickBotCollabRequestBase(request),
      reviewBeforeSend: true,
      status: 'draft_ready',
      executionSessionId: request.executionSessionId,
      decidedAt: request.decidedAt,
      updatedAt: this.now(),
    });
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
      const meta = providedMeta ?? (await this.readSessionMeta(sessionId));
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
    const workspaceBotsWatcher = await watchFlockKeyPrefix({
      repo,
      docId: getWorkspaceFlockDocId(this.deps.workspaceId),
      keyPrefix: 'bot',
      isDisposed: () => this.disposed,
      onChange: () => {
        void this.reconcileRequestsWatcher();
        void this.scanSettledOutgoingRequests();
        void this.syncIncomingInboxCards();
      },
      logger: this.deps.logger,
    });
    if (this.disposed) {
      workspaceBotsWatcher.dispose();
      return;
    }
    this.workspaceBotsWatcher?.dispose();
    this.workspaceBotsWatcher = workspaceBotsWatcher;

    await this.reconcileRequestsWatcher();
    await this.scanSettledOutgoingRequests();
    await this.syncIncomingInboxCards();
  }

  /**
   * Keeps `{workspaceId}:br` joined and live-synced only while this user owns at
   * least one active Bot in the workspace so non-Bot workspaces open zero `:br`
   * sync rooms, while Bot owners receive incoming requests and `wakeOnSettle`
   * outcomes in real time.
   */
  private reconcileRequestsWatcher(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.activeReconcilePromise) {
      this.reconcilePending = true;
      return this.activeReconcilePromise;
    }
    const run = (async () => {
      try {
        do {
          this.reconcilePending = false;
          await this.reconcileRequestsWatcherOnce();
        } while (this.reconcilePending && !this.disposed);
      } catch (error) {
        reportIfWasmFault(error);
        this.deps.logger.debug(
          `[bot-collab-request] Reconciling {workspaceId}:br watcher failed: ${formatErrorMessage(error)}`
        );
      } finally {
        this.activeReconcilePromise = null;
      }
    })();
    this.activeReconcilePromise = run;
    return run;
  }

  private async reconcileRequestsWatcherOnce(): Promise<void> {
    if (this.disposed) return;
    const repo = this.deps.manager.repo;
    if (typeof repo?.openFlockDoc !== 'function') return;
    const bots = await readVerifiedWorkspaceBotsFromRepo(repo, this.deps.workspaceId);
    if (this.disposed) return;
    const hasOwnedActiveBot = bots.some(
      (bot) => !bot.isArchived && bot.ownerUserId === this.deps.userId
    );
    if (!hasOwnedActiveBot) {
      this.requestsWatcher?.dispose();
      this.requestsWatcher = null;
      return;
    }
    if (this.requestsWatcher) return;
    const onRequestUpdate = () => {
      void this.scanSettledOutgoingRequests();
      void this.syncIncomingInboxCards();
    };
    const watcher = await watchFlockKeyPrefix({
      repo,
      docId: getBotRequestsFlockDocId(this.deps.workspaceId),
      keyPrefix: 'request',
      joinRoom: true,
      isDisposed: () => this.disposed,
      onChange: onRequestUpdate,
      onSynced: onRequestUpdate,
      logger: this.deps.logger,
    });
    if (this.disposed) {
      watcher.dispose();
      return;
    }
    this.requestsWatcher = watcher;
  }

  private async syncIncomingInboxCards(): Promise<void> {
    if (this.disposed) return;
    try {
      const bots = await readVerifiedWorkspaceBotsFromRepo(
        this.deps.manager.repo,
        this.deps.workspaceId
      );
      if (this.disposed) return;
      if (!bots.some((bot) => !bot.isArchived && bot.ownerUserId === this.deps.userId)) {
        return;
      }
      const allRequests = await readAllBotCollabRequestsFromRepo(
        this.deps.manager.repo,
        this.deps.workspaceId
      );
      if (this.disposed) return;
      const incoming = allRequests.filter(
        (req) =>
          req.toOwnerUserId === this.deps.userId &&
          (req.status === 'pending' || req.status === 'draft_ready')
      );
      const activeIds = new Set(incoming.map((req) => `collab_request_${req.id}`));
      const cards = await readBotInboxCardsFromRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        this.deps.userId
      );
      for (const req of incoming) {
        const cardId = `collab_request_${req.id}`;
        const existing = cards[cardId];
        const targetBot = await readWorkspaceBotByIdFromRepo(
          this.deps.manager.repo,
          this.deps.workspaceId,
          req.toBotId
        );
        const sourceSessionId = targetBot?.activeSessionId ?? req.fromSessionId;
        const isNotify = resolveBotCollabRequestKind(req) === 'notify';
        const sender = req.fromUserName?.trim() || req.fromUserId;
        const isDraftReady = req.status === 'draft_ready';
        const title = isNotify
          ? `Notification from ${sender}`
          : isDraftReady
            ? `Review draft for ${sender}`
            : `Request from ${sender}`;
        const summary = req.prompt.trim().slice(0, 150);
        const options = isNotify
          ? [{ id: 'acknowledge', label: 'Got it', recommended: true }]
          : isDraftReady
            ? [
                { id: 'approve', label: 'Send draft', recommended: true },
                { id: 'decline', label: 'Cancel draft' },
              ]
            : [
                { id: 'approve', label: 'Allow', recommended: true },
                { id: 'draft', label: 'Draft first' },
                { id: 'decline', label: 'Decline' },
              ];
        const createdCard = existing
          ? undefined
          : createAgentInboxCardDoc({
              id: cardId,
              forUserId: this.deps.userId,
              botId: req.toBotId,
              sourceSessionId,
              kind: isNotify ? 'fyi' : 'approval',
              title,
              summary,
              details: req.prompt.trim().slice(0, 250),
              options,
              subjectRef: `collab_request:${req.id}`,
              priority: 20,
              isBlocking: !isNotify,
              createdAt: req.createdAt,
            });
        await upsertBotInboxCardInRepo(
          this.deps.manager.repo,
          this.deps.workspaceId,
          this.deps.userId,
          cardId,
          (latest) => {
            if (latest) {
              // Allow reopening a card that transitioned through 'running' -> 'draft_ready',
              // while keeping truly terminal settled requests immutable.
              const reopenForDraft =
                isDraftReady &&
                latest.status === 'closed' &&
                latest.resolution?.status === 'running';
              if ((latest.status === 'resolved' || latest.status === 'closed') && !reopenForDraft) {
                return latest;
              }
              return (
                normalizeBotInboxCardDoc(
                  {
                    ...latest,
                    status: !reopenForDraft && latest.status === 'snoozed' ? 'snoozed' : 'active',
                    ...(reopenForDraft ? { resolvedAt: undefined, resolution: undefined } : {}),
                    title,
                    summary,
                    options,
                    updatedAt: this.now(),
                  },
                  cardId
                ) ?? latest
              );
            }
            return (
              createdCard ??
              createAgentInboxCardDoc({
                id: cardId,
                forUserId: this.deps.userId,
                botId: req.toBotId,
                sourceSessionId,
                kind: isNotify ? 'fyi' : 'approval',
                title,
                summary,
                details: req.prompt.trim().slice(0, 250),
                options,
                subjectRef: `collab_request:${req.id}`,
                priority: 20,
                isBlocking: !isNotify,
                createdAt: req.createdAt,
              })
            );
          }
        );
      }
      for (const card of Object.values(cards)) {
        if (!card.subjectRef?.startsWith('collab_request:')) continue;
        if (activeIds.has(card.id)) continue;
        if (card.status !== 'active' && card.status !== 'snoozed') continue;
        const requestId = card.subjectRef.slice('collab_request:'.length);
        const req = allRequests.find((candidate) => candidate.id === requestId);
        // While a "Draft first" request is running to generate its draft, do not close
        // the card prematurely; once the draft lands (`draft_ready`) it updates in place.
        if (req?.status === 'running' && req.reviewBeforeSend) continue;
        const settledAt =
          (req && 'completedAt' in req ? req.completedAt : undefined) ??
          req?.updatedAt ??
          this.now();
        await upsertBotInboxCardInRepo(
          this.deps.manager.repo,
          this.deps.workspaceId,
          this.deps.userId,
          card.id,
          (latest) => {
            const target = latest ?? card;
            if (target.status !== 'active' && target.status !== 'snoozed') return target;
            return (
              normalizeBotInboxCardDoc(
                {
                  ...target,
                  status: req?.status === 'completed' ? 'resolved' : 'closed',
                  resolvedAt: settledAt,
                  updatedAt: this.now(),
                  resolution: {
                    settledBy: 'human',
                    status: req?.status ?? 'cancelled',
                    resolvedAt: settledAt,
                  },
                  snoozeUntil: undefined,
                  automaticallyHeld: undefined,
                },
                target.id
              ) ?? target
            );
          }
        );
      }
    } catch (error) {
      this.deps.logger.debug(`[bot-collab] inbox card sync skipped: ${formatErrorMessage(error)}`);
    }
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
    // Single-row O(1) lookup of this user's deterministic Primary Bot BEFORE opening
    // `{workspaceId}:br`, so workspaces without a hosted Primary Bot never open `:br`.
    const primaryBotId = derivePrimaryBotId(this.deps.workspaceId, this.deps.userId);
    const read = await readWorkspaceBotByIdStrict(
      this.deps.manager.repo,
      this.deps.workspaceId,
      primaryBotId
    );
    if (this.disposed || !read.ok) return;
    const callerBot = verifyWorkspaceBot(read.bot, this.deps.workspaceId);
    if (
      !callerBot ||
      callerBot.isArchived ||
      callerBot.kind !== 'primary' ||
      callerBot.ownerUserId !== this.deps.userId ||
      callerBot.machineId !== this.deps.machineId
    ) {
      return;
    }

    const allRequests = await readAllBotCollabRequestsFromRepo(
      this.deps.manager.repo,
      this.deps.workspaceId
    );
    if (this.disposed || allRequests.length === 0) return;

    await this.saveHistory(
      allRequests.filter(
        (req) =>
          isTerminalBotCollabRequestStatus(req.status) &&
          (req.fromUserId === this.deps.userId || req.toOwnerUserId === this.deps.userId)
      )
    );
    if (this.disposed) return;

    const now = this.now();
    const candidates = allRequests.filter((req): req is SettledWakeCollabRequest => {
      if (req.wakeOnSettle !== true) return false;
      if (resolveBotCollabRequestKind(req) === 'notify') return false;
      if (req.fromUserId !== this.deps.userId) return false;
      if (!isSettledWakeRequest(req)) return false;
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

    for (const req of candidates) {
      if (this.disposed) return;
      if (this.wokenResultIds.has(req.id) || this.inFlightWakes.has(req.id)) continue;
      if (req.fromBotId && req.fromBotId !== callerBot.id) continue;
      await this.enqueueSettledResultWake(req, callerBot);
    }
  }

  private async checkSessionHasWakeTurn(
    sessionId: SessionId,
    meta: SessionMeta,
    wakeUserTurnId: string
  ): Promise<'present' | 'missing' | 'unavailable'> {
    const doc = await this.deps.manager.getOrCreateSessionDoc(sessionId);
    if (this.disposed) return 'unavailable';
    const queued = (await doc.getDocState())?.mq ?? [];
    if (
      queued.some(
        (entry) => entry.userTurnId === wakeUserTurnId || entry.operationId === wakeUserTurnId
      )
    ) {
      return 'present';
    }
    const backend = await createSessionBackend(doc, meta);
    const existingTurn = await backend.readTurn(wakeUserTurnId);
    if (existingTurn.state === 'ready' || existingTurn.state === 'invalid') {
      return 'present';
    }
    return existingTurn.state === 'missing' ? 'missing' : 'unavailable';
  }

  private enqueueSettledResultWake(
    req: SettledWakeCollabRequest,
    callerBot: VerifiedWorkspaceBot
  ): Promise<void> {
    return this.trackInFlight(this.enqueueSettledResultWakeInner(req, callerBot));
  }

  private async enqueueSettledResultWakeInner(
    req: SettledWakeCollabRequest,
    callerBot: VerifiedWorkspaceBot
  ): Promise<void> {
    this.inFlightWakes.add(req.id);
    try {
      const targetSessionId = callerBot.activeSessionId;
      const primaryMeta = await this.readSessionMeta(targetSessionId);
      const cliType = primaryMeta?.cliType;
      const agentType = primaryMeta?.agentType;
      if (
        !primaryMeta ||
        primaryMeta.machineId !== this.deps.machineId ||
        !cliType ||
        !agentType ||
        !isBotRuntimeAgentAllowed(primaryMeta)
      ) {
        return;
      }

      const wakeUserTurnId = `${COLLAB_RESULT_WAKE_TURN_PREFIX}${req.id}`;
      const operationId = wakeUserTurnId;
      const targetCheck = await this.checkSessionHasWakeTurn(
        targetSessionId,
        primaryMeta,
        wakeUserTurnId
      );
      if (targetCheck === 'present') {
        this.rememberWokenResult(req.id);
        return;
      }
      if (targetCheck !== 'missing') {
        return;
      }

      // When the Bot switched machines (activeSessionId changed), also check the archived origin
      // session so requests already woken on the previous host are never re-woken on the new host.
      if (req.fromSessionId !== targetSessionId) {
        const originRecord = await this.deps.manager.repo
          .getDocMeta(getSessionRoomId(req.fromSessionId))
          .catch(() => undefined);
        const originMeta =
          originRecord && !isLoroRepoDocDeleted(originRecord)
            ? (originRecord.meta as SessionMeta | undefined)
            : undefined;
        if (originMeta) {
          const originCheck = await this.checkSessionHasWakeTurn(
            req.fromSessionId,
            originMeta,
            wakeUserTurnId
          );
          if (originCheck === 'present') {
            this.rememberWokenResult(req.id);
            return;
          }
        }
      }

      const doc = await this.deps.manager.getOrCreateSessionDoc(targetSessionId);
      if (this.disposed) return;

      const toOwnerName = await this.resolveDisplayName(req.toOwnerName, req.toOwnerUserId);
      const wakeBase = {
        requestId: req.id,
        toBotId: req.toBotId,
        toBotName: req.toBotName,
        toOwnerUserId: req.toOwnerUserId,
        ...(toOwnerName ? { toOwnerName } : {}),
        prompt: req.prompt,
      };
      const prompt = buildBotCollabResultWakePrompt(
        req.status === 'completed'
          ? {
              ...wakeBase,
              status: 'completed',
              ...(req.replyText ? { replyText: req.replyText } : {}),
            }
          : req.status === 'rejected'
            ? {
                ...wakeBase,
                status: 'rejected',
                ...(req.rejectionReason ? { rejectionReason: req.rejectionReason } : {}),
              }
            : { ...wakeBase, status: 'failed', error: req.error }
      );

      await enqueueBotSessionTurn({
        manager: this.deps.manager,
        workspaceId: this.deps.workspaceId,
        bot: callerBot,
        sessionId: targetSessionId,
        machineId: this.deps.machineId,
        meta: primaryMeta,
        doc,
        userId: this.deps.userId,
        prompt,
        ...(req.status === 'completed' && req.replyFile ? { attachments: [req.replyFile] } : {}),
        operationId,
        userTurnId: wakeUserTurnId,
        author: { v: 1, kind: 'system' },
        now: this.now(),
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
  private async appendOwnerAuditReceipt(settled: SettledWakeCollabRequest): Promise<void> {
    try {
      const targetBot = await readWorkspaceBotByIdFromRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        settled.toBotId
      );
      if (
        targetBot?.ownerUserId !== settled.toOwnerUserId ||
        targetBot.ownerUserId !== this.deps.userId
      ) {
        return;
      }
      const primaryMeta = await this.readSessionMeta(targetBot.activeSessionId);
      if (!primaryMeta) return;

      const fromUserName = await this.resolveDisplayName(settled.fromUserName, settled.fromUserId);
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
              meta: buildBotCollabNoticeMeta(
                fromUserName ? { ...settled, fromUserName } : settled,
                'incoming',
                settledAt
              ),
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
