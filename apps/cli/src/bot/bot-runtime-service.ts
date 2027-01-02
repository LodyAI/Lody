import {
  botWatchdogTurnId,
  getServerNow,
  getSessionRoomId,
  isBotBackgroundContextSession,
  isBotSession,
  isFreshLodyPresenceState,
  readMessageAuthor,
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
import { resolveBotMentionsPromptHeader } from '@/bot/bot-mention-context';
import { resolveGroupChatContextHeader } from '@/bot/bot-group-chat-context';
import { resolveBotPromptReplyHeader } from '@/bot/bot-reply-context';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { getAliveDocMeta } from '@/lib/loro/repo-existence';
import { reportIfWasmFault } from '@/lib/loro/wasm-runtime-health';
import { AutomationWakeGate } from '@/automations/wake-gate';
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
} from './bot-catalog';
import { BOT_HUMAN_TURN_GUIDANCE, BotTurnController } from './bot-turn-controller';

const DAEMON_WAKE_TURN_PREFIXES = [
  'botWatchdog:',
  'bot-watchdog:',
  'botInboxResolve:',
  'botQuestionAnswer:',
  'botTrigger:',
  'botPromise:',
  'botChildWatch:',
  'botCollabWake:',
  'operation-batch:',
  'automation:',
] as const;

/**
 * Identifies whether `userTurnId` represents a direct human chat turn rather
 * than a daemon wake, delegated agent turn, or external/system event.
 */
export function isDirectHumanBotTurnId(
  userTurnId: string | undefined,
  authorKind?: string
): boolean {
  if (!userTurnId) return false;
  if (DAEMON_WAKE_TURN_PREFIXES.some((prefix) => userTurnId.startsWith(prefix))) {
    return false;
  }
  if (authorKind === 'agent' || authorKind === 'external' || authorKind === 'system') {
    return false;
  }
  return true;
}

interface BotTurnPromptHeaders {
  readonly replyContextHeader?: string;
  readonly botMentionsHeader?: string;
  readonly groupChatContextHeader?: string;
  readonly openInboxCardsHeader?: string;
  readonly turnGuidanceHeader?: string;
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
  readonly turnController?: BotTurnController;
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
  private readonly wakeGate = new AutomationWakeGate({
    wallNow: getServerNow,
    followProcessPowerState: true,
  });
  private readonly childWatchdog: BotChildWatchdog;
  private inboxSweep?: BotInboxSweep;
  private triggerService?: BotTriggerService;
  private collabRequestService?: BotCollabRequestService;
  private readonly turnController: BotTurnController;
  private readonly groupChatMembersBySession = new Map<SessionId, readonly string[]>();

  constructor(deps: BotRuntimeServiceDeps) {
    this.deps = deps;
    this.turnController = deps.turnController ?? new BotTurnController();
    if (deps.userId) {
      this.inboxSweep = new BotInboxSweep({
        workspaceId: deps.workspaceId,
        machineId: deps.machineId,
        userId: deps.userId,
        manager: deps.workspaceDocument,
        logger: deps.logger,
        wakeGate: this.wakeGate,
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
      hasIntentionalWait: (sessionId) =>
        deps.operationCoordinator.hasPendingWorkForRequester(sessionId),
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
          author: { v: 1, kind: 'system' },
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
    this.wakeGate.dispose();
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

  getTurnController(): BotTurnController {
    return this.turnController;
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
    const [
      replyContextHeader,
      botMentionsHeader,
      groupChatContextHeader,
      openInboxCardsHeader,
      turnGuidanceHeader,
    ] = await Promise.all([
      userTurnId
        ? this.readReplyContextHeader(workspaceId, sessionId, userTurnId, ownMeta)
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
      resolveGroupChatContextHeader({
        repo: this.deps.workspaceDocument.repo,
        workspaceId,
        sessionId,
        ownMeta,
        requesterUserId,
        previousMembersBySession: this.groupChatMembersBySession,
        resolveUserDisplayName: this.deps.resolveUserDisplayName,
      }).catch(() => undefined),
      this.readOpenInboxCardsHeader(workspaceId, ownMeta),
      userTurnId ? this.readTurnGuidanceHeader(sessionId, userTurnId, ownMeta) : undefined,
    ]);
    return {
      ...(replyContextHeader ? { replyContextHeader } : {}),
      ...(botMentionsHeader ? { botMentionsHeader } : {}),
      ...(groupChatContextHeader ? { groupChatContextHeader } : {}),
      ...(openInboxCardsHeader ? { openInboxCardsHeader } : {}),
      ...(turnGuidanceHeader ? { turnGuidanceHeader } : {}),
    };
  }

  private async readOpenInboxCardsHeader(
    workspaceId: WorkspaceId,
    ownMeta: SessionMeta | undefined
  ): Promise<string | undefined> {
    try {
      if (!ownMeta || !isBotSession(ownMeta) || isBotBackgroundContextSession(ownMeta)) {
        return undefined;
      }
      const ownerUserId = this.deps.userId?.trim();
      if (!ownerUserId || (ownMeta.userId && ownMeta.userId !== ownerUserId)) {
        return undefined;
      }
      const botId = readSessionBotId(ownMeta);
      if (!botId) return undefined;
      const allCards = await readBotInboxCardsFromRepo(
        this.deps.workspaceDocument.repo,
        workspaceId,
        ownerUserId
      );
      const openCards = Object.values(allCards)
        .filter(
          (card) => card.botId === botId && (card.status === 'active' || card.status === 'snoozed')
        )
        .sort((a, b) => b.priority - a.priority || b.updatedAt - a.updatedAt);
      if (openCards.length === 0) return undefined;
      const MAX_CARDS = 12;
      const sanitize = (value: string) => value.replace(/\s+/g, ' ').replace(/</g, '&lt;').trim();
      const lines = openCards.slice(0, MAX_CARDS).map((card) => {
        const parts = [
          `id=${card.id}`,
          `ref=inbox:${card.id}`,
          `kind=${card.kind}`,
          `status=${card.status}`,
          `title="${sanitize(card.title).replace(/"/g, "'")}"`,
        ];
        if (card.subject?.kind === 'pr' && card.subject.url) {
          parts.push(`url=${sanitize(card.subject.url)}`);
        } else if (card.subject?.kind === 'doc' && card.subject.url) {
          parts.push(`url=${sanitize(card.subject.url)}`);
        } else if (card.subject?.kind === 'preview' && card.subject.url) {
          parts.push(`url=${sanitize(card.subject.url)}`);
        }
        return `- ${parts.join(' | ')}`;
      });
      if (openCards.length > MAX_CARDS) {
        lines.push(
          `- (+${openCards.length - MAX_CARDS} more open cards; call lody_bot_inbox list)`
        );
      }
      return `<open_inbox_cards>\n${lines.join('\n')}\n</open_inbox_cards>`;
    } catch (error) {
      this.deps.logger.debug(
        `[${ownMeta?.id ?? 'bot'}] Omitting open inbox cards header: ${formatErrorMessage(error)}`
      );
      return undefined;
    }
  }

  private async readTurnGuidanceHeader(
    sessionId: SessionId,
    userTurnId: string,
    ownMeta: SessionMeta | undefined
  ): Promise<string | undefined> {
    try {
      if (!ownMeta || !isBotSession(ownMeta) || isBotBackgroundContextSession(ownMeta)) {
        return undefined;
      }
      if (!isDirectHumanBotTurnId(userTurnId)) {
        return undefined;
      }
      const sessionDoc = await this.deps.workspaceDocument.getOrCreateSessionDoc(sessionId);
      const backend = await createSessionBackend(sessionDoc, ownMeta);
      const input = await backend.history.readTurn(userTurnId);
      if (input.state === 'ready' && input.turn.role === 'user') {
        const author = readMessageAuthor(input.turn.author);
        if (!isDirectHumanBotTurnId(userTurnId, author?.kind)) {
          return undefined;
        }
      }
      return BOT_HUMAN_TURN_GUIDANCE;
    } catch (error) {
      this.deps.logger.debug(
        `[${sessionId}] Omitting Bot turn guidance for ${userTurnId}: ${formatErrorMessage(error)}`
      );
      return undefined;
    }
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
}
