import {
  getServerNow,
  normalizeBotRunConfig,
  normalizeSessionTurnInputConfig,
  verifyWorkspaceBotOwnership,
  type MachineId,
  type SessionId,
  type SessionImagePayload,
  type SessionInputBlock,
  type SessionMeta,
  type SessionTurnInputConfig,
  type WorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import { readWorkspaceBotForSession } from '@/bot/bot-catalog';
import { resolveTurnDispatchDefaultsFromHistory } from '@/commands/session';
import type { LoroDocumentManager, SessionDocument } from '@/lib/loro/doc';
import { createSessionBackend } from '@/session/session-backend';

const DEFAULT_HISTORY_WINDOW = 12;

type SessionBackendLike = Awaited<ReturnType<typeof createSessionBackend>>;

export interface EnqueueBotSessionTurnOptions {
  readonly manager: LoroDocumentManager;
  readonly workspaceId?: WorkspaceId;
  readonly bot?: Pick<WorkspaceBot, 'id' | 'kind' | 'ownerUserId' | 'runConfig'> | null;
  readonly sessionId: SessionId;
  readonly machineId: MachineId;
  readonly meta: SessionMeta;
  readonly doc?: SessionDocument;
  readonly userId: string;
  readonly prompt: string;
  readonly images?: readonly SessionImagePayload[];
  readonly operationId: string;
  readonly userTurnId?: string;
  readonly now?: number;
  readonly historyWindow?: number;
  readonly historySource?: {
    readonly sessionId: SessionId;
    readonly meta: SessionMeta;
    readonly doc?: SessionDocument;
    readonly backend?: SessionBackendLike;
    readonly window?: number;
  };
  readonly overrides?: Partial<SessionTurnInputConfig>;
  readonly isAborted?: () => boolean;
  readonly onEnqueued?: () => void;
  readonly enqueueSessionCheck?: (sessionId: SessionId) => void;
}

export interface EnqueueBotSessionTurnResult {
  readonly queued: boolean;
  readonly operationId: string;
  readonly userTurnId: string;
}

/**
 * Enqueues a daemon-originated Bot turn onto `sessionId`'s durable message queue
 * with deterministic turn identity, inherited dispatch defaults, fail-closed E2EE
 * execution-intent signing, and causal queue signaling.
 */
export async function enqueueBotSessionTurn(
  options: EnqueueBotSessionTurnOptions
): Promise<EnqueueBotSessionTurnResult> {
  const { manager, sessionId, machineId, meta, userId, prompt, operationId } = options;
  const userTurnId = options.userTurnId ?? operationId;
  const cliType = meta.cliType;
  const agentType = meta.agentType;
  if (!cliType || !agentType) {
    throw new Error('Bot session runtime configuration is missing cliType or agentType');
  }

  const targetDoc = options.doc ?? (await manager.getOrCreateSessionDoc(sessionId));
  const historySource = options.historySource;
  const sourceMeta = historySource?.meta ?? meta;

  // Prefer the first-class `WorkspaceBot.runConfig` as the single source of truth
  // across main chat, IM channels, triggers, and collab executions. When a
  // verified Bot row exists (even with `runConfig` unset), never copy stale model
  // or thinking overrides from main chat history so changes to Bot config or
  // Lody Agent defaults take effect immediately on every channel without sending
  // a dummy message. Only legacy `botId`-less sessions fall back to history.
  let verifiedBot: Pick<WorkspaceBot, 'id' | 'kind' | 'ownerUserId' | 'runConfig'> | null = null;
  if (options.bot !== undefined) {
    verifiedBot =
      options.bot &&
      (!options.workspaceId || verifyWorkspaceBotOwnership(options.bot, options.workspaceId))
        ? options.bot
        : null;
  } else if (options.workspaceId) {
    const lookedUp = await readWorkspaceBotForSession(
      manager.repo,
      options.workspaceId,
      sourceMeta
    );
    verifiedBot =
      lookedUp && verifyWorkspaceBotOwnership(lookedUp, options.workspaceId) ? lookedUp : null;
  }

  let defaults:
    | ReturnType<typeof resolveTurnDispatchDefaultsFromHistory>
    | Partial<SessionTurnInputConfig>
    | undefined;
  if (verifiedBot) {
    const botRunConfig = normalizeBotRunConfig(verifiedBot.runConfig);
    if (botRunConfig) {
      defaults = {
        ...(botRunConfig.modelId ? { modelId: botRunConfig.modelId } : {}),
        ...(botRunConfig.configOptionValues
          ? { configOptionValues: { ...botRunConfig.configOptionValues } }
          : {}),
      };
    }
  } else {
    const sourceWindow = historySource?.window ?? options.historyWindow ?? DEFAULT_HISTORY_WINDOW;
    const sourceDoc =
      historySource?.doc ??
      (historySource && historySource.sessionId !== sessionId
        ? await manager.getOrCreateSessionDoc(historySource.sessionId)
        : targetDoc);
    const sourceBackend =
      historySource?.backend ?? (await createSessionBackend(sourceDoc, sourceMeta));

    const historyCount = await sourceBackend.readHistoryCount();
    const recentRows =
      historyCount > 0
        ? await sourceBackend.readHistoryDirectory(
            Math.max(0, historyCount - sourceWindow),
            historyCount
          )
        : [];
    defaults = resolveTurnDispatchDefaultsFromHistory(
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
      sourceMeta
    );
  }

  const inputBlocks: SessionInputBlock[] = [
    ...(prompt ? [{ type: 'text' as const, text: prompt }] : []),
    ...(options.images ?? []).map((image) => ({
      type: 'image' as const,
      ...image,
    })),
  ];

  const acpSessionConfig = {
    ...normalizeSessionTurnInputConfig(defaults),
    ...(meta.acpSessionId ? { resume: meta.acpSessionId } : {}),
    ...(options.overrides ?? {}),
    prompt,
    inputBlocks,
    cliType,
    agentType,
  };
  if (options.overrides) {
    const record = acpSessionConfig as Record<string, unknown>;
    for (const [key, value] of Object.entries(options.overrides)) {
      if (
        value === undefined &&
        key !== 'prompt' &&
        key !== 'inputBlocks' &&
        key !== 'cliType' &&
        key !== 'agentType'
      ) {
        delete record[key];
      }
    }
  }

  let e2eeIntent: string | undefined;
  if (manager.isEncryptedWorkspace()) {
    e2eeIntent = await manager.signMachineInput({
      sessionId,
      targetMachineId: machineId,
      userTurnId,
      inputConfig: acpSessionConfig,
    });
    if (!e2eeIntent) {
      throw new Error('E2EE_EXECUTION_INTENT_UNAVAILABLE');
    }
  }

  if (options.isAborted?.()) {
    return { queued: false, operationId, userTurnId };
  }

  const now = options.now ?? getServerNow();
  await targetDoc.pushMessageQueue({
    task: prompt,
    userId,
    userTurnId,
    operationId,
    timestamp: new Date(now).toISOString(),
    isEditing: false,
    editingStartedAt: undefined,
    project: meta.project,
    acpSessionConfig,
    e2eeIntent,
  });
  options.onEnqueued?.();

  if (targetDoc.handle) {
    await targetDoc.signalMessageQueue();
  }
  options.enqueueSessionCheck?.(sessionId);

  return { queued: true, operationId, userTurnId };
}
