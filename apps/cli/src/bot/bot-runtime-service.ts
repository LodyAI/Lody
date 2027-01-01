import { randomUUID } from 'node:crypto';
import {
  BOT_TURN_DIGEST_MESSAGE_PREFIX,
  botWatchdogTurnId,
  buildBotTurnEndDigest,
  getServerNow,
  getSessionRoomId,
  isBotBackgroundContextSession,
  isBotSession,
  isFreshLodyPresenceState,
  readSessionBotId,
  type MachineId,
  type SessionId,
  type SessionInputBlock,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import type {
  BotTriggerService,
  BotTriggerTurnOutcomeInput,
} from '@/automations/connectors/service';
import type { BotCollabRequestService } from './bot-collab-request-service';
import { enqueueBotSessionTurn } from './bot-turn-enqueue';
import { classifyMachinePresence } from '@/commands/session-machine-presence';
import { listAliveSessionMetas } from '@/lib/command-runtime';
import {
  extractChildDirectTailSummary,
  resolveBotProjectFactsDelta,
} from '@/bot/bot-project-delta';
import { resolveBotMentionsPromptHeader } from '@/bot/bot-mention-context';
import { resolveBotPromptReplyHeader } from '@/bot/bot-reply-context';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { getAliveDocMeta } from '@/lib/loro/repo-existence';
import { reportIfWasmFault } from '@/lib/loro/wasm-runtime-health';
import { buildChildTurnWatchdogSnapshot, BotChildWatchdog } from '@/bot/bot-child-watchdog';
import { BotInboxSweep } from '@/bot/bot-inbox-sweep';
import type { LodyOperationCoordinator } from '@/orchestration/operation-coordinator';
import { createSessionBackend } from '@/session/session-backend';
import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';
import {
  isBotRuntimeAgentAllowed,
  readBotCoordinatorWorkContext,
  readBotInboxCardsFromRepo,
  readBotTurnDigestFromRepo,
  writeBotTurnDigestInRepo,
} from './bot-catalog';

interface BotTurnPromptHeaders {
  readonly replyContextHeader?: string;
  readonly projectFactsDeltaHeader?: string;
  readonly botMentionsHeader?: string;
}

interface BotRuntimeServiceDeps {
  readonly machineId: MachineId;
  readonly workspaceId: WorkspaceId;
  readonly userId?: string;
  readonly workspaceDocument: LoroDocumentManager;
  readonly operationCoordinator: LodyOperationCoordinator;
  readonly logger: Logger;
  readonly hasLocalActiveTurn: (sessionId: SessionId) => boolean;
  readonly enqueueSessionCheck: (sessionId: SessionId) => void;
  readonly resolveUserDisplayName?: (userId: string) => Promise<string | undefined>;
}

/**
 * Dedicated CLI runtime owner for first-class Bots.
 *
 * Isolates Bot system-prompt/MCP bootstrap, turn-level reply & project-facts
 * delta headers, child-session watchdog monitoring, and Connector trigger
 * wiring from the generic `MessageHandler` and `Session` runtime.
 */
export class BotRuntimeService {
  private readonly deps: BotRuntimeServiceDeps;
  private readonly childWatchdog: BotChildWatchdog;
  private inboxSweep?: BotInboxSweep;
  private triggerService?: BotTriggerService;
  private collabRequestService?: BotCollabRequestService;
  private readonly digestLocks = new Map<SessionId, Promise<boolean>>();
  private readonly lastDigestBySession = new Map<SessionId, { id: string; body: string }>();

  constructor(deps: BotRuntimeServiceDeps) {
    this.deps = deps;
    if (deps.userId) {
      this.inboxSweep = new BotInboxSweep({
        workspaceId: deps.workspaceId,
        machineId: deps.machineId,
        userId: deps.userId,
        manager: deps.workspaceDocument,
        logger: deps.logger,
        enqueueSessionCheck: deps.enqueueSessionCheck,
      });
    }
    this.childWatchdog = new BotChildWatchdog({
      machineId: deps.machineId,
      logger: deps.logger,
      now: getServerNow,
      listSessionMetas: async () =>
        (await listAliveSessionMetas(deps.workspaceDocument)).map((row) => row.meta),
      readSessionMeta: (sessionId) =>
        getAliveDocMeta<SessionMeta>(deps.workspaceDocument, getSessionRoomId(sessionId)),
      readCoordinatorWorkContext: (coordinator) =>
        readBotCoordinatorWorkContext(deps.workspaceDocument, deps.workspaceId, coordinator),
      hasLocalActiveTurn: deps.hasLocalActiveTurn,
      readMachinePresence: async (targetMachineId) =>
        classifyMachinePresence(
          await deps.workspaceDocument.getMachinePresenceView(),
          targetMachineId
        ),
      isOwnerViewingSession: (sessionId, userId) => {
        try {
          const states = deps.workspaceDocument.getPresenceStates?.() ?? {};
          const nowMs = getServerNow();
          for (const state of Object.values(states)) {
            if (
              state.kind === 'session-viewing' &&
              state.sessionId === sessionId &&
              state.userId === userId &&
              isFreshLodyPresenceState(state, nowMs)
            ) {
              return true;
            }
          }
        } catch (error) {
          reportIfWasmFault(error);
        }
        return false;
      },
      readChildTurnSnapshot: async (sessionId, userTurnId, meta) => {
        if (meta.machineId !== deps.machineId) {
          return undefined;
        }
        const doc = await deps.workspaceDocument.getOrCreateSessionDoc(sessionId);
        const backend = await createSessionBackend(doc, meta);
        const read = await backend.readTurn(`assistant:${userTurnId}`);
        const assistantTurn = read.state === 'ready' ? read.turn : undefined;
        return buildChildTurnWatchdogSnapshot(assistantTurn, meta);
      },
      dispatchWake: async ({ coordinator, payload, prompt }) => {
        if (
          !coordinator.cliType ||
          !coordinator.agentType ||
          !coordinator.userId ||
          !isBotRuntimeAgentAllowed(coordinator)
        ) {
          return;
        }
        await enqueueBotSessionTurn({
          manager: deps.workspaceDocument,
          workspaceId: deps.workspaceId,
          sessionId: coordinator.id,
          machineId: deps.machineId,
          meta: coordinator,
          userId: coordinator.userId,
          prompt,
          operationId: botWatchdogTurnId(payload),
          now: getServerNow(),
          enqueueSessionCheck: deps.enqueueSessionCheck,
        });
      },
    });
  }

  start(): void {
    this.childWatchdog.start();
    this.inboxSweep?.start();
  }

  async stop(): Promise<void> {
    await Promise.all([this.childWatchdog.stop(), this.inboxSweep?.stop()]);
  }

  setTriggers(service: BotTriggerService | undefined): void {
    this.triggerService = service;
  }

  getTriggers(): BotTriggerService | undefined {
    return this.triggerService;
  }

  setCollabRequests(service: BotCollabRequestService | undefined): void {
    this.collabRequestService = service;
  }

  getCollabRequests(): BotCollabRequestService | undefined {
    return this.collabRequestService;
  }

  async onTurnOutcome(input: BotTriggerTurnOutcomeInput): Promise<void> {
    if (this.triggerService) {
      try {
        await this.triggerService.handleTurnOutcome(input);
      } catch (error) {
        this.deps.logger.debug(
          `[${input.sessionId}] Bot trigger turn settlement skipped: ${formatErrorMessage(error)}`
        );
      }
    }
    if (this.collabRequestService) {
      try {
        await this.collabRequestService.handleTurnOutcome(input);
      } catch (error) {
        this.deps.logger.debug(
          `[${input.sessionId}] Bot collaboration request turn settlement skipped: ${formatErrorMessage(error)}`
        );
      }
    }
  }

  /**
   * Appends (or replaces) a single compact Needs-you digest bubble on an open
   * interactive Bot coordinator assistant turn right before turn finalization.
   * Skips quietly when there are no active/held cards or when the digest text
   * is unchanged from the latest unreplaced digest bubble.
   */
  async maybeAppendTurnEndDigest(args: {
    sessionId: SessionId;
    turnId?: string;
    backend: Awaited<ReturnType<typeof createSessionBackend>>;
  }): Promise<boolean> {
    if (!this.deps.userId) return false;
    const prevLock = this.digestLocks.get(args.sessionId) ?? Promise.resolve(false);
    const run = prevLock.catch(() => false).then(() => this.runTurnEndDigest(args));
    this.digestLocks.set(args.sessionId, run);
    try {
      return await run;
    } finally {
      if (this.digestLocks.get(args.sessionId) === run) {
        this.digestLocks.delete(args.sessionId);
      }
    }
  }

  private async runTurnEndDigest(args: {
    sessionId: SessionId;
    turnId?: string;
    backend: Awaited<ReturnType<typeof createSessionBackend>>;
  }): Promise<boolean> {
    try {
      const ownMeta = await this.readAliveSessionMeta(args.sessionId);
      if (!isBotSession(ownMeta) || isBotBackgroundContextSession(ownMeta)) return false;
      const metaOwner = ownMeta?.userId?.trim();
      if (metaOwner && metaOwner !== this.deps.userId) return false;
      const botId = readSessionBotId(ownMeta);
      if (!botId) return false;

      const allCards = await readBotInboxCardsFromRepo(
        this.deps.workspaceDocument.repo,
        this.deps.workspaceId,
        this.deps.userId
      );
      const botCards = Object.values(allCards).filter((card) => card.botId === botId);
      const digest = buildBotTurnEndDigest(botCards);

      const historyCount = await args.backend.readHistoryCount();
      const windowStart = Math.max(0, historyCount - 200);
      const recentTurns =
        historyCount > 0 ? await args.backend.readHistoryDirectory(windowStart, historyCount) : [];
      const replacedIds = new Set<string>();
      const digests: Array<{ id: string; body: string }> = [];
      for (const row of recentTurns) {
        if (row.scalars?.role !== 'assistant' || !row.turnId) continue;
        const turnRead = await args.backend.readTurn(row.turnId).catch(() => null);
        if (!turnRead || turnRead.state !== 'ready') continue;
        for (const item of turnRead.turn.items ?? []) {
          const rec = item as { type?: string; id?: string; body?: string; replaces?: string[] };
          if (rec.type !== 'bot_message') continue;
          if (Array.isArray(rec.replaces)) {
            for (const target of rec.replaces) replacedIds.add(target);
          }
          if (typeof rec.id === 'string' && rec.id.startsWith(BOT_TURN_DIGEST_MESSAGE_PREFIX)) {
            digests.push({ id: rec.id, body: typeof rec.body === 'string' ? rec.body : '' });
          }
        }
      }
      const cached =
        this.lastDigestBySession.get(args.sessionId) ??
        (await readBotTurnDigestFromRepo(
          this.deps.workspaceDocument.repo,
          this.deps.workspaceId,
          botId,
          args.sessionId
        ));
      if (cached) this.lastDigestBySession.set(args.sessionId, cached);
      const latestDigest =
        [...digests].reverse().find((d) => !replacedIds.has(d.id)) ??
        (cached && !replacedIds.has(cached.id) ? cached : undefined);

      // When all cards settle to 0, clear an existing unreplaced digest bubble
      // rather than leaving a stale "**Needs you (N)**" line in the transcript.
      const clearedBody = 'All caught up — no open Needs-you items.';
      if (!digest) {
        if (!latestDigest || latestDigest.body === clearedBody) return false;
        const messageId = `${BOT_TURN_DIGEST_MESSAGE_PREFIX}${randomUUID()}`;
        const result = await args.backend.applyHistoryAction({
          kind: 'bot-output',
          ...(args.turnId ? { turnId: args.turnId } : {}),
          output: {
            kind: 'message',
            id: messageId,
            body: clearedBody,
            replaces: [latestDigest.id],
            edited: true,
            createdAt: getServerNow(),
          },
        });
        if (result.matched) {
          const pointer = { id: messageId, body: clearedBody };
          this.lastDigestBySession.set(args.sessionId, pointer);
          await writeBotTurnDigestInRepo(
            this.deps.workspaceDocument.repo,
            this.deps.workspaceId,
            botId,
            args.sessionId,
            pointer
          );
        }
        return Boolean(result.matched);
      }

      if (latestDigest && latestDigest.body === digest.markdown) return false;

      const messageId = `${BOT_TURN_DIGEST_MESSAGE_PREFIX}${randomUUID()}`;
      const result = await args.backend.applyHistoryAction({
        kind: 'bot-output',
        ...(args.turnId ? { turnId: args.turnId } : {}),
        output: {
          kind: 'message',
          id: messageId,
          body: digest.markdown,
          ...(latestDigest ? { replaces: [latestDigest.id], edited: true } : {}),
          createdAt: getServerNow(),
        },
      });
      if (result.matched) {
        const pointer = { id: messageId, body: digest.markdown };
        this.lastDigestBySession.set(args.sessionId, pointer);
        await writeBotTurnDigestInRepo(
          this.deps.workspaceDocument.repo,
          this.deps.workspaceId,
          botId,
          args.sessionId,
          pointer
        );
      }
      return Boolean(result.matched);
    } catch (error) {
      this.deps.logger.debug(
        `[${args.sessionId}] Bot turn-end digest skipped: ${formatErrorMessage(error)}`
      );
      return false;
    }
  }

  readDiagnostics(sessionId: SessionId) {
    return this.deps.operationCoordinator.readBotStoreDiagnostics(sessionId);
  }

  private readAliveSessionMeta(sessionId: SessionId): Promise<SessionMeta | undefined> {
    return getAliveDocMeta<SessionMeta>(
      this.deps.workspaceDocument,
      getSessionRoomId(sessionId)
    ).catch(() => undefined);
  }

  /**
   * Computes turn-level Bot headers (thread reply anchor, workspace project
   * facts delta, and factual `<bot_mentions>` context for any mentioned Bots).
   * Ordinary sessions still receive `<bot_mentions>` when the turn mentions a Bot.
   */
  async resolveTurnPromptHeaders(args: {
    workspaceId: WorkspaceId;
    sessionId: SessionId;
    userTurnId: string | undefined;
    requesterUserId?: string;
    inputBlocks?: readonly SessionInputBlock[];
    authoredInputBlocks?: readonly SessionInputBlock[];
  }): Promise<BotTurnPromptHeaders> {
    const {
      workspaceId,
      sessionId,
      userTurnId,
      requesterUserId,
      inputBlocks,
      authoredInputBlocks,
    } = args;
    const hasMentionsInput = Boolean(inputBlocks && inputBlocks.length > 0);
    if (!userTurnId && !hasMentionsInput) return {};
    const ownMeta = await this.readAliveSessionMeta(sessionId);
    const [replyContextHeader, projectFactsDeltaHeader, botMentionsHeader] = await Promise.all([
      userTurnId
        ? this.readReplyContextHeader(workspaceId, sessionId, userTurnId, ownMeta)
        : undefined,
      userTurnId
        ? this.readProjectFactsDeltaHeader(workspaceId, sessionId, userTurnId, ownMeta)
        : undefined,
      inputBlocks && hasMentionsInput
        ? this.readBotMentionsHeader({
            workspaceId,
            sessionId,
            ownMeta,
            requesterUserId,
            inputBlocks,
            authoredInputBlocks,
          })
        : undefined,
    ]);
    return {
      ...(replyContextHeader ? { replyContextHeader } : {}),
      ...(projectFactsDeltaHeader ? { projectFactsDeltaHeader } : {}),
      ...(botMentionsHeader ? { botMentionsHeader } : {}),
    };
  }

  private async readBotMentionsHeader(args: {
    workspaceId: WorkspaceId;
    sessionId: SessionId;
    ownMeta: SessionMeta | undefined;
    requesterUserId?: string;
    inputBlocks: readonly SessionInputBlock[];
    authoredInputBlocks?: readonly SessionInputBlock[];
  }): Promise<string | undefined> {
    try {
      return await resolveBotMentionsPromptHeader({
        repo: this.deps.workspaceDocument.repo,
        workspaceId: args.workspaceId,
        sessionId: args.sessionId,
        ownMeta: args.ownMeta ?? null,
        requesterUserId: args.requesterUserId,
        inputBlocks: args.inputBlocks,
        authoredInputBlocks: args.authoredInputBlocks,
        resolveUserDisplayName: this.deps.resolveUserDisplayName,
      });
    } catch (error) {
      this.deps.logger.warn(
        `[${args.sessionId}] Omitting bot mentions context: ${formatErrorMessage(error)}`
      );
      return undefined;
    }
  }

  private async readReplyContextHeader(
    workspaceId: WorkspaceId,
    sessionId: SessionId,
    userTurnId: string,
    ownMeta: SessionMeta | undefined
  ): Promise<string | undefined> {
    try {
      if (isBotBackgroundContextSession(ownMeta)) return undefined;
      const isCoordinator = isBotSession(ownMeta);
      const sessionDoc = await this.deps.workspaceDocument.getOrCreateSessionDoc(sessionId);
      const backend = await createSessionBackend(sessionDoc, ownMeta);
      const targetMetaCache = new Map<SessionId, Promise<SessionMeta | undefined>>();
      const readTargetMeta = (targetId: SessionId) => {
        const cached = targetMetaCache.get(targetId);
        if (cached) return cached;
        const pending = this.readAliveSessionMeta(targetId);
        targetMetaCache.set(targetId, pending);
        return pending;
      };
      return await resolveBotPromptReplyHeader({
        history: backend.history,
        workspaceId,
        userTurnId,
        isCoordinator,
        readSessionTitle: async (targetId) => (await readTargetMeta(targetId))?.title,
        readSessionLatestUserMsgId: async (targetId) =>
          (await readTargetMeta(targetId))?.latestUserMsgId,
      });
    } catch (error) {
      this.deps.logger.warn(
        `[${sessionId}] Omitting reply context for ${userTurnId}: ${formatErrorMessage(error)}`
      );
      return undefined;
    }
  }

  private async readProjectFactsDeltaHeader(
    workspaceId: WorkspaceId,
    sessionId: SessionId,
    userTurnId: string,
    ownMeta: SessionMeta | undefined
  ): Promise<string | undefined> {
    try {
      if (!isBotSession(ownMeta) || isBotBackgroundContextSession(ownMeta) || !ownMeta?.userId) {
        return undefined;
      }
      const cursorStore = this.deps.operationCoordinator.getBotCursorStore();
      if (!cursorStore) return undefined;
      const [aliveSessions, coordinatorContext] = await Promise.all([
        listAliveSessionMetas(this.deps.workspaceDocument),
        readBotCoordinatorWorkContext(this.deps.workspaceDocument, workspaceId, ownMeta),
      ]);
      return await resolveBotProjectFactsDelta({
        workspaceId,
        coordinatorSessionId: sessionId,
        coordinatorBotId: coordinatorContext.botId,
        childScope: coordinatorContext.childScope,
        userTurnId,
        allSessionMetas: aliveSessions.map((entry) => entry.meta),
        rawWorkItems: coordinatorContext.workItems,
        cursorStore,
        readChildTail: async (childSessionId, previousLatestUserMsgId) => {
          const childMeta = await this.readAliveSessionMeta(childSessionId);
          const remoteTimeout =
            childMeta?.machineId && childMeta.machineId !== this.deps.machineId ? 800 : 0;
          return await this.deps.workspaceDocument.readSessionDocTransiently(
            childSessionId,
            async (childDoc) => {
              const childBackend = await createSessionBackend(childDoc, childMeta);
              return await extractChildDirectTailSummary({
                history: childBackend.history,
                coordinatorSessionId: sessionId,
                previousLatestUserMsgId,
              });
            },
            { remoteSyncTimeoutMs: remoteTimeout }
          );
        },
      });
    } catch (error) {
      this.deps.logger.warn(
        `[${sessionId}] Omitting project facts delta for ${userTurnId}: ${formatErrorMessage(error)}`
      );
      return undefined;
    }
  }
}
