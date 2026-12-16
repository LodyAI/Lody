import { randomUUID } from 'node:crypto';
import {
  BOT_COLLAB_REQUEST_REASON_MAX_CHARS,
  BOT_COLLAB_REQUEST_REPLY_MAX_CHARS,
  BOT_COLLAB_REQUEST_RETENTION_LIMIT,
  SessionStatusFactory,
  createSessionBotMarker,
  getServerNow,
  getSessionRoomId,
  isLoroRepoDocDeleted,
  normalizeSessionTurnInputConfig,
  readSessionBotContextKind,
  readSessionBotId,
  verifyWorkspaceBotOwnership,
  type BotCollabRequestAction,
  type BotCollabRequestDoc,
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
import { resolveTurnDispatchDefaultsFromHistory } from '@/commands/session';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { createSessionBackend } from '@/session/session-backend';
import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';
import {
  pruneSettledCollabRequestsInRepo,
  readBotCollabRequestByIdFromRepo,
  readBotWorkItemsFromRepo,
  readWorkspaceBotByIdFromRepo,
  writeBotCollabRequestInRepo,
} from './bot-catalog';

const COLLAB_REQUEST_CONTEXT_KEY_PREFIX = 'request:';
const MAX_WORK_ITEMS_CONTEXT = 24;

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

const extractAssistantTextFromItems = (
  items: ReadonlyArray<{ type: string; text?: string; markdown?: string }> | undefined
): string => {
  if (!Array.isArray(items) || items.length === 0) return '';
  const parts: string[] = [];
  for (const item of items) {
    if (item.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
      parts.push(item.text.trim());
    } else if (
      item.type === 'bot_bubble' &&
      typeof item.markdown === 'string' &&
      item.markdown.trim()
    ) {
      parts.push(item.markdown.trim());
    }
  }
  return parts.join('\n\n').trim();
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
  private disposed = false;

  constructor(deps: BotCollabRequestServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? getServerNow;
  }

  dispose(): void {
    this.disposed = true;
    this.inFlightApprovals.clear();
    this.privateDrafts.clear();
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
          return await this.handleReject(sessionId, existing, action.reason);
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
          return await this.handleSendDraft(sessionId, existing, action.replyText);
        case 'cancel_draft':
          return await this.handleCancelDraft(sessionId, existing, action.reason);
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

  private async handleApprove(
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

      await this.deps.manager.repo.upsertDocMeta(getSessionRoomId(executionSessionId), contextMeta);
      const executionDoc = await this.deps.manager.getOrCreateSessionDoc(executionSessionId);

      const primaryDoc = await this.deps.manager.getOrCreateSessionDoc(targetBot.activeSessionId);
      const primaryBackend = await createSessionBackend(primaryDoc, primaryMeta);
      const historyCount = await primaryBackend.readHistoryCount();
      const recentRows = await primaryBackend.readHistoryDirectory(
        Math.max(0, historyCount - 8),
        historyCount
      );
      const defaults = resolveTurnDispatchDefaultsFromHistory(
        recentRows.flatMap((entry) =>
          entry.scalars?.role === 'user'
            ? [
                {
                  role: 'user' as const,
                  inputConfig: normalizeSessionTurnInputConfig(entry.inputConfig),
                },
              ]
            : []
        ),
        primaryMeta
      );

      const workItems = await readBotWorkItemsFromRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        targetBot.id
      );
      const prompt = formatCollabRequestPrompt({ request: effectiveRequest, workItems });
      const userTurnId = randomUUID();
      const acpSessionConfig = {
        ...normalizeSessionTurnInputConfig(defaults),
        // Never inherit third-party MCP servers or resume owner's private ACP transcript.
        mcpServerIds: [] as never[],
        resume: undefined,
        prompt,
        inputBlocks: [{ type: 'text' as const, text: prompt }],
        cliType,
        agentType,
      };
      const e2eeIntent = this.deps.manager.isEncryptedWorkspace()
        ? await this.deps.manager.signMachineInput({
            sessionId: executionSessionId,
            targetMachineId: this.deps.machineId,
            userTurnId,
            inputConfig: acpSessionConfig,
          })
        : undefined;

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

      await executionDoc.pushMessageQueue({
        task: prompt,
        userId: this.deps.userId,
        userTurnId,
        operationId: `bot_collab_request:${existing.id}`,
        timestamp: new Date(now).toISOString(),
        isEditing: false,
        editingStartedAt: undefined,
        project: contextMeta.project,
        acpSessionConfig,
        e2eeIntent,
      });
      if (executionDoc.handle) {
        await this.deps.manager.repo.upsertDocMeta(getSessionRoomId(executionSessionId), {
          messageQueueUpdatedAt: now,
        } as Partial<SessionMeta>);
      }
      this.deps.enqueueSessionCheck?.(executionSessionId);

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
        this.privateDrafts.set(existing.id, recovered);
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
      await writeBotCollabRequestInRepo(this.deps.manager.repo, this.deps.workspaceId, toBotId, {
        ...existing,
        status: 'failed',
        error: errorMsg,
        completedAt: now,
        updatedAt: now,
      });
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
      this.privateDrafts.set(existing.id, boundedReply);
      await writeBotCollabRequestInRepo(this.deps.manager.repo, this.deps.workspaceId, toBotId, {
        ...existing,
        status: 'draft_ready',
        executionSessionId: input.sessionId,
        updatedAt: now,
      });
      return true;
    }

    await writeBotCollabRequestInRepo(this.deps.manager.repo, this.deps.workspaceId, toBotId, {
      ...existing,
      status: 'completed',
      replyText: boundedReply,
      completedAt: now,
      updatedAt: now,
    });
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
        const direct = extractAssistantTextFromItems(
          read.turn.items as ReadonlyArray<{ type: string; text?: string; markdown?: string }>
        );
        if (direct) return direct;
      }
      return await this.readLatestAssistantText(sessionId, meta);
    } catch (error) {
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
          const text = extractAssistantTextFromItems(
            read.turn.items as ReadonlyArray<{ type: string; text?: string; markdown?: string }>
          );
          if (text) return text;
        }
      }
      return '';
    } catch {
      return '';
    }
  }

  private async archiveExecutionSession(sessionId: SessionId): Promise<void> {
    try {
      await this.deps.manager.repo.upsertDocMeta(getSessionRoomId(sessionId), {
        isArchived: true,
      } as Partial<SessionMeta>);
    } catch (error) {
      this.deps.logger.debug(
        `[bot-collab-request] Failed archiving isolated execution session ${sessionId}: ${formatErrorMessage(error)}`
      );
    }
  }
}
