import crypto from 'node:crypto';
import {
  getServerNow,
  getSessionRoomId,
  isBotBackgroundContextSession,
  isBotSession,
  isFreshLodyPresenceState,
  isLoroRepoDocDeleted,
  normalizeSessionTurnInputConfig,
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
import { resolveTurnDispatchDefaultsFromHistory } from '@/commands/session';
import { classifyMachinePresence } from '@/commands/session-machine-presence';
import { listAliveSessionMetas } from '@/lib/command-runtime';
import {
  extractChildDirectTailSummary,
  resolveBotProjectFactsDelta,
} from '@/bot/bot-project-delta';
import { resolveBotMentionsPromptHeader } from '@/bot/bot-mention-context';
import { resolveBotPromptReplyHeader } from '@/bot/bot-reply-context';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { reportIfWasmFault } from '@/lib/loro/wasm-runtime-health';
import { buildChildTurnWatchdogSnapshot, BotChildWatchdog } from '@/bot/bot-child-watchdog';
import type { LodyOperationCoordinator } from '@/orchestration/operation-coordinator';
import { createSessionBackend } from '@/session/session-backend';
import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';
import {
  readMergedBotWorkItems,
  resolveBotSessionBootstrap,
  resolveSessionBotIdFromRepo,
  type BotSessionBootstrap,
} from './bot-catalog';

export interface BotTurnPromptHeaders {
  readonly replyContextHeader?: string;
  readonly projectFactsDeltaHeader?: string;
  readonly botMentionsHeader?: string;
}

export interface BotRuntimeServiceDeps {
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
      readSessionMeta: async (sessionId) => {
        const row = await deps.workspaceDocument.repo.getDocMeta(getSessionRoomId(sessionId));
        return row?.meta && !isLoroRepoDocDeleted(row) ? (row.meta as SessionMeta) : undefined;
      },
      readBotWorkItems: async (coordinatorSessionId) => {
        const [metaRow, doc] = await Promise.all([
          deps.workspaceDocument.repo
            .getDocMeta(getSessionRoomId(coordinatorSessionId))
            .catch(() => undefined),
          deps.workspaceDocument.getOrCreateSessionDoc(coordinatorSessionId),
        ]);
        const state = await doc.getDocState();
        return await readMergedBotWorkItems({
          repo: deps.workspaceDocument.repo,
          workspaceId: deps.workspaceId,
          meta: metaRow?.meta as SessionMeta | undefined,
          sessionWorkItems: state?.workItems,
        });
      },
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
        const cliType = coordinator.cliType;
        const agentType = coordinator.agentType;
        if (!cliType || !agentType || !coordinator.userId) return;

        const doc = await deps.workspaceDocument.getOrCreateSessionDoc(coordinator.id);
        const backend = await createSessionBackend(doc, coordinator);
        const historyCount = await backend.readHistoryCount();
        const recentRows = await backend.readHistoryDirectory(
          Math.max(0, historyCount - 12),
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
          coordinator
        );
        const now = getServerNow();
        const wakeUserTurnId = crypto.randomUUID();
        const acpSessionConfig = {
          ...normalizeSessionTurnInputConfig(defaults),
          prompt,
          inputBlocks: [{ type: 'text' as const, text: prompt }],
          cliType,
          agentType,
          ...(coordinator.acpSessionId ? { resume: coordinator.acpSessionId } : {}),
        };
        const e2eeIntent = deps.workspaceDocument.isEncryptedWorkspace()
          ? await deps.workspaceDocument.signMachineInput({
              sessionId: coordinator.id,
              targetMachineId: deps.machineId,
              userTurnId: wakeUserTurnId,
              inputConfig: acpSessionConfig,
            })
          : undefined;
        await doc.pushMessageQueue({
          task: prompt,
          userId: coordinator.userId,
          userTurnId: wakeUserTurnId,
          operationId: `watchdog:${payload.childSessionId}:${payload.userTurnId}:${payload.reason}`,
          timestamp: new Date(now).toISOString(),
          isEditing: false,
          editingStartedAt: undefined,
          project: coordinator.project,
          acpSessionConfig,
          e2eeIntent,
        });
        if (doc.handle) {
          const updatedAt = Math.max(now, (coordinator.messageQueueUpdatedAt ?? 0) + 1);
          await deps.workspaceDocument.repo.upsertDocMeta(getSessionRoomId(coordinator.id), {
            messageQueueUpdatedAt: updatedAt,
          } as Partial<SessionMeta>);
        }
        deps.enqueueSessionCheck(coordinator.id);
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

  async resolveSessionBootstrap(
    meta: Pick<SessionMeta, 'id' | 'userId' | 'bot'> | null | undefined
  ): Promise<BotSessionBootstrap> {
    return await resolveBotSessionBootstrap(
      this.deps.workspaceDocument.repo,
      this.deps.workspaceId,
      meta
    );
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
    const [replyContextHeader, projectFactsDeltaHeader, botMentionsHeader] = await Promise.all([
      userTurnId ? this.readReplyContextHeader(workspaceId, sessionId, userTurnId) : undefined,
      userTurnId ? this.readProjectFactsDeltaHeader(workspaceId, sessionId, userTurnId) : undefined,
      inputBlocks && inputBlocks.length > 0
        ? this.readBotMentionsHeader({
            workspaceId,
            sessionId,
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
    requesterUserId?: string;
    inputBlocks: readonly SessionInputBlock[];
    authoredInputBlocks?: readonly SessionInputBlock[];
  }): Promise<string | undefined> {
    try {
      return await resolveBotMentionsPromptHeader({
        repo: this.deps.workspaceDocument.repo,
        workspaceId: args.workspaceId,
        sessionId: args.sessionId,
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
    userTurnId: string
  ): Promise<string | undefined> {
    try {
      const ownMetaRow = await this.deps.workspaceDocument.repo
        .getDocMeta(getSessionRoomId(sessionId))
        .catch(() => undefined);
      const ownMeta = ownMetaRow?.meta as SessionMeta | undefined;
      if (isBotBackgroundContextSession(ownMeta)) return undefined;
      const isCoordinator = isBotSession(ownMeta);
      const sessionDoc = await this.deps.workspaceDocument.getOrCreateSessionDoc(sessionId);
      const backend = await createSessionBackend(sessionDoc, ownMeta);
      return await resolveBotPromptReplyHeader({
        history: backend.history,
        workspaceId,
        userTurnId,
        isCoordinator,
        readSessionTitle: async (targetId) => {
          const targetRow = await this.deps.workspaceDocument.repo
            .getDocMeta(getSessionRoomId(targetId))
            .catch(() => undefined);
          return (targetRow?.meta as SessionMeta | undefined)?.title;
        },
        readSessionLatestUserMsgId: async (targetId) => {
          const targetRow = await this.deps.workspaceDocument.repo
            .getDocMeta(getSessionRoomId(targetId))
            .catch(() => undefined);
          return (targetRow?.meta as SessionMeta | undefined)?.latestUserMsgId;
        },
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
    userTurnId: string
  ): Promise<string | undefined> {
    try {
      const ownMetaRow = await this.deps.workspaceDocument.repo
        .getDocMeta(getSessionRoomId(sessionId))
        .catch(() => undefined);
      const ownMeta = ownMetaRow?.meta as SessionMeta | undefined;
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
          const childMetaRow = await this.deps.workspaceDocument.repo
            .getDocMeta(getSessionRoomId(childSessionId))
            .catch(() => undefined);
          const childMeta = childMetaRow?.meta as SessionMeta | undefined;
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
