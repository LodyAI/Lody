import {
  getServerNow,
  getSessionRoomId,
  isBotBackgroundContextSession,
  isBotSession,
  isFreshLodyPresenceState,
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
import type { LodyOperationCoordinator } from '@/orchestration/operation-coordinator';
import { createSessionBackend } from '@/session/session-backend';
import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';
import {
  isBotRuntimeAgentAllowed,
  readBotWorkItemsForSession,
  readMergedBotWorkItems,
  resolveSessionBotIdFromRepo,
} from './bot-catalog';

interface BotTurnPromptHeaders {
  readonly replyContextHeader?: string;
  readonly projectFactsDeltaHeader?: string;
  readonly botMentionsHeader?: string;
}

interface BotRuntimeServiceDeps {
  readonly machineId: MachineId;
  readonly workspaceId: WorkspaceId;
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
  private triggerService?: BotTriggerService;
  private collabRequestService?: BotCollabRequestService;

  constructor(deps: BotRuntimeServiceDeps) {
    this.deps = deps;
    this.childWatchdog = new BotChildWatchdog({
      machineId: deps.machineId,
      logger: deps.logger,
      now: getServerNow,
      listSessionMetas: async () =>
        (await listAliveSessionMetas(deps.workspaceDocument)).map((row) => row.meta),
      readSessionMeta: (sessionId) =>
        getAliveDocMeta<SessionMeta>(deps.workspaceDocument, getSessionRoomId(sessionId)),
      readBotWorkItems: (coordinatorSessionId) =>
        readBotWorkItemsForSession(deps.workspaceDocument, deps.workspaceId, coordinatorSessionId),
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
          operationId: `watchdog:${payload.childSessionId}:${payload.userTurnId}:${payload.reason}`,
          now: getServerNow(),
          enqueueSessionCheck: deps.enqueueSessionCheck,
        });
      },
    });
  }

  start(): void {
    this.childWatchdog.start();
  }

  async stop(): Promise<void> {
    await this.childWatchdog.stop();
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
        listSessionMetas: async () =>
          (await listAliveSessionMetas(this.deps.workspaceDocument)).map((entry) => entry.meta),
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
      const [sessionDoc, aliveSessions, coordinatorBotId] = await Promise.all([
        this.deps.workspaceDocument.getOrCreateSessionDoc(sessionId),
        listAliveSessionMetas(this.deps.workspaceDocument),
        resolveSessionBotIdFromRepo(this.deps.workspaceDocument.repo, workspaceId, ownMeta),
      ]);
      const docState = await sessionDoc.getDocState();
      const mergedWorkItems = await readMergedBotWorkItems({
        repo: this.deps.workspaceDocument.repo,
        workspaceId,
        meta: ownMeta,
        sessionWorkItems: docState?.workItems,
      });
      return await resolveBotProjectFactsDelta({
        workspaceId,
        coordinatorSessionId: sessionId,
        coordinatorBotId,
        coordinatorUserId: ownMeta.userId,
        userTurnId,
        allSessionMetas: aliveSessions.map((entry) => entry.meta),
        rawWorkItems: mergedWorkItems,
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
