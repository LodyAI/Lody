import {
  isBotSession,
  readSessionBotContextKind,
  resolveSessionConversationConfig,
  type MemoryBinding,
  type WorkspaceId,
} from '@lody/shared';
import {
  assertBotSessionExecutionAccess,
  resolveBotSessionBootstrap,
  resolveEffectiveTurnMemoryBinding,
  type BotConnectedChannelsReader,
  type MemoryBootstrapReader,
} from '@/bot/bot-catalog';
import {
  areConcreteAgentIdentitiesEqual,
  buildPendingUserHistoryEntry,
  getServerNow,
  getSessionRoomId,
  isSessionGoalActive,
  normalizeSessionInputBlocks,
  normalizeSessionTurnInputConfig,
  resolvePendingAgentSwitchHandover,
  resolveSessionMcpSelection,
  sessionEditAndResendFailure,
  SessionStatusFactory,
  type ACPSessionId,
  type McpServerId,
  type SessionEditAndResendResponse,
  type SessionEditAndResendSpec,
  type SessionId,
  type SessionLegacyMetaFields,
  type SessionMeta,
  type SessionTurnInputConfig,
} from '@lody/shared';
import {
  readSessionHistoryMetadata,
  resolveEditableTail,
  type EditableTailTurn,
  type SessionHistoryMetadata,
  type SessionTurn,
} from '@lody/shared/session-data';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import type { Logger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';
import type { SessionExecutionService } from './session-execution-service';
import type { ISession, SessionManager } from './session-manager';
import type { SessionUserResolver } from './session-user-resolver';
import {
  createSessionBackend,
  readRecentTurnDirectory,
  type SessionHistoryReadPort,
} from './session-backend';

function isSameSessionProviderBinding(
  a: Pick<SessionMeta, 'machineId' | 'agentConfigId' | 'cliType' | 'agentType' | 'acpSessionId'>,
  b: Pick<SessionMeta, 'machineId' | 'agentConfigId' | 'cliType' | 'agentType' | 'acpSessionId'>
): boolean {
  return (
    a.machineId === b.machineId &&
    a.acpSessionId === b.acpSessionId &&
    areConcreteAgentIdentitiesEqual(a, b)
  );
}

/** Under the rewrite barrier, read Roost membership directly. The shared planner
 * needs the latest user and the preceding boundary, including switch notices. */
async function readEditableHistory(
  backend: SessionHistoryReadPort
): Promise<readonly EditableTailTurn[]> {
  if (backend.kind !== 'roost')
    return typeof backend.readHistoryQuery === 'function'
      ? backend.readHistoryQuery()
      : readSessionHistoryMetadata(backend.history);

  const tail: EditableTailTurn[] = [];
  for await (const row of readRecentTurnDirectory(backend.history)) {
    const turn = row.scalars;
    if (!turn) return [];
    if (!tail.length) {
      if (turn.role === 'user') tail.push({ ...turn, inputConfig: row.inputConfig });
    } else if (turn.role === 'system') {
      const notice = await backend.readTurn(turn.id);
      if (notice.state !== 'ready') return [];
      tail.push(notice.turn);
    } else {
      tail.push(turn);
      if (turn.role === 'assistant' || turn.role === 'user') break;
    }
  }
  return tail.reverse();
}

export type SessionEditAndResendInput = Omit<SessionEditAndResendSpec, 'inputConfig'> & {
  inputConfig: SessionTurnInputConfig;
};

/**
 * The raw last-user position, used only for the idempotency/stale pre-check
 * before the editable-tail rule is consulted. The rule itself (eligibility,
 * boundary) lives once in the shared planner.
 */
const lastUserIndex = (history: readonly SessionHistoryMetadata[]): number => {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    if (history[index]?.role === 'user') return index;
  }
  return -1;
};

export class SessionEditAndResendService {
  private readonly inFlight = new Map<string, Promise<SessionEditAndResendResponse>>();

  constructor(
    private readonly deps: {
      workspaceDocument: LoroDocumentManager;
      sessionManager: SessionManager;
      executionService: SessionExecutionService;
      userResolver: SessionUserResolver;
      logger: Logger;
      workspaceId: string;
      machineId: string;
      enqueueDispatch(sessionId: SessionId): void;
      readMemoryBootstrap?: MemoryBootstrapReader;
      listBotConnectedChannels?: BotConnectedChannelsReader;
    }
  ) {}

  async editAndResend(spec: SessionEditAndResendInput): Promise<SessionEditAndResendResponse> {
    const key = `${spec.sessionId}:${spec.replacementUserTurnId}`;
    const existing = this.inFlight.get(key);
    if (existing) return await existing;
    const operation = this.editAndResendInner(spec).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, operation);
    return await operation;
  }

  private async editAndResendInner(
    spec: SessionEditAndResendInput
  ): Promise<SessionEditAndResendResponse> {
    if (spec.expectedUserTurnId === spec.replacementUserTurnId) {
      return sessionEditAndResendFailure(
        spec,
        'USER_TURN_NOT_EDITABLE',
        'The replacement user turn must use a new id.'
      );
    }
    const sessionDoc = await this.deps.workspaceDocument.getOrCreateSessionDoc(spec.sessionId);
    const meta = await sessionDoc.getMetaState();
    if (!meta) {
      return sessionEditAndResendFailure(spec, 'SESSION_NOT_FOUND', 'Session was not found.');
    }
    if (meta.machineId !== this.deps.machineId) {
      return sessionEditAndResendFailure(
        spec,
        'MACHINE_ACCESS_DENIED',
        'Session belongs to another machine.'
      );
    }
    if (meta.isArchived) {
      return sessionEditAndResendFailure(
        spec,
        'SESSION_ARCHIVED',
        'Archived sessions cannot be edited.'
      );
    }
    try {
      await assertBotSessionExecutionAccess(
        this.deps.workspaceDocument.repo,
        this.deps.workspaceId as WorkspaceId,
        meta,
        spec.requestedByUserId
      );
    } catch (error) {
      return sessionEditAndResendFailure(spec, 'MACHINE_ACCESS_DENIED', formatErrorMessage(error));
    }
    if (meta.cliType !== 'builtin' || (meta.agentType !== 'codex' && meta.agentType !== 'claude')) {
      return sessionEditAndResendFailure(
        spec,
        'UNSUPPORTED_AGENT',
        'Edit and resend is only available for builtin Codex and Claude Code.'
      );
    }

    const backend = await createSessionBackend(sessionDoc, meta);
    const [history, editableTurns] = await Promise.all([
      readSessionHistoryMetadata(backend.history),
      typeof backend.readHistoryQuery === 'function' ? backend.readHistoryQuery() : null,
    ]);
    const lastUser = lastUserIndex(history);
    if (history[lastUser]?.id === spec.replacementUserTurnId) {
      try {
        await this.deps.executionService.acceptInboxHumanInput({
          sessionId: spec.sessionId,
          inputId: spec.replacementUserTurnId,
          userId: spec.requestedByUserId,
          config: history[lastUser]?.inputConfig ?? spec.inputConfig,
        });
      } catch (cause) {
        return sessionEditAndResendFailure(spec, 'HISTORY_WRITE_FAILED', formatErrorMessage(cause));
      }
      this.deps.enqueueDispatch(spec.sessionId);
      return this.success(spec);
    }
    if (history[lastUser]?.id !== spec.expectedUserTurnId) {
      return sessionEditAndResendFailure(
        spec,
        'STALE_USER_TURN',
        'The last user message changed before the edit was applied.'
      );
    }
    const pendingHandover = resolvePendingAgentSwitchHandover(meta);
    if (pendingHandover) {
      const pendingTriggerIndex = history.findIndex(
        (entry) => entry.id === pendingHandover.triggerUserTurnId
      );
      if (pendingTriggerIndex < 0 || pendingTriggerIndex >= lastUser) {
        return sessionEditAndResendFailure(
          spec,
          'USER_TURN_NOT_EDITABLE',
          'The last user message has no safe provider turn boundary.'
        );
      }
    }
    const editable = resolveEditableTail<EditableTailTurn>(
      editableTurns ?? history,
      spec.expectedUserTurnId
    );
    if (!editable) {
      return sessionEditAndResendFailure(
        spec,
        'USER_TURN_NOT_EDITABLE',
        'The last user message has no safe provider turn boundary.'
      );
    }

    const legacyMeta = meta as SessionMeta & SessionLegacyMetaFields;
    const latestGoal = (await backend.readLatestGoal()) ?? legacyMeta.latestGoal;
    if (isSessionGoalActive(latestGoal)) {
      return sessionEditAndResendFailure(
        spec,
        'ACTIVE_AUTOMATION',
        'Edit and resend is unavailable while session automation is active.'
      );
    }

    const releaseBarrier = this.deps.executionService.tryAcquireSessionRewriteBarrier(
      spec.sessionId
    );
    if (!releaseBarrier) {
      return sessionEditAndResendFailure(
        spec,
        'INTERNAL_ERROR',
        'Another edit is already being applied.'
      );
    }

    let runtime: ISession | null = null;
    let preparedSessionId: ACPSessionId | null = null;
    let oldAcpSessionId: ACPSessionId | null = null;
    let ownsCreatedRuntime = false;
    let committed = false;
    let commitEditable = editable;
    let commitMeta = meta;
    const discardPrepared = async (): Promise<void> => {
      if (!runtime) return;
      if (ownsCreatedRuntime) {
        const created = runtime;
        runtime = null;
        preparedSessionId = null;
        this.deps.sessionManager.detachSession?.(created);
        await created.terminate?.(true).catch((error: unknown) => {
          this.deps.logger.debug(
            `[${spec.sessionId}] Failed to terminate uncommitted replacement ACP session: ${formatErrorMessage(error)}`
          );
        });
        return;
      }
      if (preparedSessionId) {
        await this.closePrepared(runtime, preparedSessionId);
        preparedSessionId = null;
      }
    };
    try {
      const acquired = await this.getOrRestoreRuntime(
        meta,
        spec.requestedByUserId,
        readSessionBotContextKind(meta) === 'collab_request'
          ? []
          : resolveSessionMcpSelection(history),
        resolveSessionConversationConfig(history).memory,
        { requireResume: editable.forkTurnId !== undefined }
      );
      runtime = acquired.runtime;
      ownsCreatedRuntime = acquired.ownsCreatedRuntime;
      const agentClient = runtime.agentClient;
      oldAcpSessionId = ownsCreatedRuntime ? null : runtime.acpSessionId;
      if (!agentClient || (!ownsCreatedRuntime && !oldAcpSessionId)) {
        await discardPrepared();
        return sessionEditAndResendFailure(
          spec,
          'ACP_SESSION_UNAVAILABLE',
          'The current ACP session is unavailable.'
        );
      }
      if (!ownsCreatedRuntime && meta.acpSessionId && oldAcpSessionId !== meta.acpSessionId) {
        return sessionEditAndResendFailure(
          spec,
          'ACP_SESSION_UNAVAILABLE',
          'The resident ACP session does not match the durable session identity.'
        );
      }

      try {
        const prepared = ownsCreatedRuntime
          ? null
          : await agentClient.prepareReplacementSession(editable.forkTurnId);
        preparedSessionId = (
          ownsCreatedRuntime ? runtime.acpSessionId : prepared?.sessionId
        ) as ACPSessionId | null;
        if (!preparedSessionId) {
          await discardPrepared();
          return sessionEditAndResendFailure(
            spec,
            'ACP_SESSION_UNAVAILABLE',
            'The current ACP session is unavailable.'
          );
        }

        const [freshMeta, freshHistory] = await Promise.all([
          sessionDoc.getMetaState(),
          readEditableHistory(backend),
        ]);
        const freshEditable = resolveEditableTail<EditableTailTurn>(
          freshHistory,
          spec.expectedUserTurnId
        );
        if (!freshMeta || !freshEditable || freshEditable.forkTurnId !== editable.forkTurnId) {
          await discardPrepared();
          return sessionEditAndResendFailure(
            spec,
            'STALE_USER_TURN',
            'The editable history boundary changed while the provider session was prepared.'
          );
        }
        if (!isSameSessionProviderBinding(freshMeta, meta)) {
          await discardPrepared();
          return sessionEditAndResendFailure(
            spec,
            'STALE_USER_TURN',
            'The session provider identity changed while the replacement was prepared.'
          );
        }
        if (freshMeta.isArchived) {
          await discardPrepared();
          return sessionEditAndResendFailure(
            spec,
            'SESSION_ARCHIVED',
            'The session was archived while the replacement was prepared.'
          );
        }
        const freshLegacyMeta = freshMeta as SessionMeta & SessionLegacyMetaFields;
        const freshGoal =
          (await backend.readLatestGoal({ forWrite: true })) ?? freshLegacyMeta.latestGoal;
        const freshExecution = this.deps.executionService.getExecutionSnapshot(spec.sessionId);
        if (isSessionGoalActive(freshGoal)) {
          await discardPrepared();
          return sessionEditAndResendFailure(
            spec,
            'ACTIVE_AUTOMATION',
            'Session automation started before the edit could be applied.'
          );
        }
        commitEditable = freshEditable;
        commitMeta = freshMeta;

        const activeTurnId = freshExecution.activeTurnId;
        if (activeTurnId) {
          if (
            this.deps.executionService.getActiveUserTurnId(spec.sessionId) !==
            spec.expectedUserTurnId
          ) {
            await discardPrepared();
            return sessionEditAndResendFailure(
              spec,
              'ACTIVE_AUTOMATION',
              'Another logical turn owns the active ACP session.'
            );
          }
          const cancelled = await this.deps.executionService.cancelSession(
            {
              type: 'session/cancel',
              sessionId: spec.sessionId,
              machineId: commitMeta.machineId,
              workspaceId: this.deps.workspaceId as never,
              turnId: activeTurnId,
            },
            { pendingInput: 'preserve', prePromptSession: 'keep', pauseInbox: false }
          );
          if (!cancelled.success) {
            await discardPrepared();
            return sessionEditAndResendFailure(
              spec,
              'CANCEL_FAILED',
              cancelled.error ?? 'The active turn could not be cancelled.'
            );
          }
          await this.deps.executionService.waitForTurnRelease(spec.sessionId, activeTurnId);
        }

        const preCommitMeta = await sessionDoc.getMetaState();
        if (
          !preCommitMeta ||
          preCommitMeta.isArchived ||
          !isSameSessionProviderBinding(preCommitMeta, commitMeta)
        ) {
          await discardPrepared();
          return sessionEditAndResendFailure(
            spec,
            'STALE_USER_TURN',
            'The session changed before the replacement could be committed.'
          );
        }
        commitMeta = preCommitMeta;

        const rejectChangedSelection = async () => {
          await discardPrepared();
          return sessionEditAndResendFailure(
            spec,
            'STALE_USER_TURN',
            'The session changed before the replacement could be committed.'
          );
        };
        let original: SessionTurn | undefined;
        try {
          if (backend.kind === 'roost') original = await backend.readLatestTurn('user');
          else {
            [original] = await backend.readHistorySelection((rows) => {
              for (let index = rows.length - 1; index >= 0; index--)
                if (rows[index]?.role === 'user') return [index];
              return [];
            });
          }
        } catch (error) {
          if (!(error instanceof Error) || !('code' in error) || error.code !== 'superseded')
            throw error;
          return await rejectChangedSelection();
        }
        if (!original || original.id !== commitEditable.turn.id)
          return await rejectChangedSelection();
        const inputConfig = this.buildReplacementInputConfig(
          commitMeta,
          original,
          spec.inputConfig,
          preparedSessionId
        );
        const inputBlocks = normalizeSessionInputBlocks(
          inputConfig.inputBlocks,
          inputConfig.prompt ?? ''
        );
        inputConfig.inputBlocks = inputBlocks;
        const pending = buildPendingUserHistoryEntry({
          userId: spec.requestedByUserId,
          inputBlocks,
          timestamp: spec.timestamp,
          inputConfig,
        });
        if (!pending) {
          await discardPrepared();
          return sessionEditAndResendFailure(
            spec,
            'USER_TURN_NOT_EDITABLE',
            'The replacement message is empty.'
          );
        }

        // Encrypted starts run only signed input. This machine writes the replacement
        // on its owner's verified request, so it signs it in the same commit, as it
        // does for every input it writes itself.
        const e2eeIntent = this.deps.workspaceDocument.isEncryptedWorkspace()
          ? await this.deps.workspaceDocument.signMachineInput({
              sessionId: spec.sessionId,
              targetMachineId: this.deps.machineId,
              userTurnId: spec.replacementUserTurnId,
              inputConfig: pending.inputConfig,
            })
          : undefined;
        if (this.deps.workspaceDocument.isEncryptedWorkspace() && !e2eeIntent)
          throw new Error('e2ee_signature_unavailable');
        const replacement: SessionTurn = {
          ...pending,
          id: spec.replacementUserTurnId,
          ...(e2eeIntent ? { e2eeIntent } : {}),
        };
        // One domain command re-runs the eligibility and active-goal rules against
        // the history read inside the store's commit; the caller cannot supply a
        // history array or a raw writer callback.
        const rollbackResult = await backend.replaceEditableTail({
          expectedUserTurnId: spec.expectedUserTurnId,
          expectedForkTurnId: commitEditable.forkTurnId,
          replacement,
          fallbackGoal: (commitMeta as SessionMeta & SessionLegacyMetaFields).latestGoal ?? null,
        });
        if (rollbackResult.status === 'rejected') {
          await discardPrepared();
          if (rollbackResult.reason.code === 'active_goal') {
            return sessionEditAndResendFailure(
              spec,
              'ACTIVE_AUTOMATION',
              'A session goal started before history replacement.'
            );
          }
          if (rollbackResult.reason.code === 'stale_boundary') {
            return sessionEditAndResendFailure(
              spec,
              'STALE_USER_TURN',
              'The editable history boundary changed before commit.'
            );
          }
          throw new Error(
            `[HISTORY_WRITE_FAILED] History replacement was rejected before commit: ${rollbackResult.reason.code}`
          );
        }
        if (rollbackResult.status !== 'accepted') {
          throw new Error(
            `[HISTORY_WRITE_FAILED] History replacement outcome is unknown: ${formatErrorMessage(rollbackResult.cause)}`
          );
        }
        const previousUserId = rollbackResult.previousUserTurnId;
        const rollbackHistory = rollbackResult.rollback;
        try {
          await this.deps.workspaceDocument.repo.upsertDocMeta(getSessionRoomId(spec.sessionId), {
            acpSessionId: preparedSessionId,
            status: SessionStatusFactory.idle(),
            latestUserMsgId: spec.replacementUserTurnId,
            lastHandledUserMsgId: previousUserId,
            processingUserMsgId: undefined,
            lastCanceledTurn: undefined,
            lastMessageAt: getServerNow(),
          });
          await this.deps.workspaceDocument.persistPendingChanges('session-edit-and-resend-commit');
        } catch (error) {
          try {
            // Await the compensation before restoring meta and persisting the
            // rollback: a compensation that is still in flight must not race the
            // follow-up state it is undoing.
            await rollbackHistory();
          } catch (rollbackError) {
            this.deps.logger.error(
              `[${spec.sessionId}] Failed to restore history after commit failure: ${formatErrorMessage(rollbackError)}`
            );
          }
          await this.deps.workspaceDocument.repo
            .upsertDocMeta(getSessionRoomId(spec.sessionId), {
              acpSessionId: commitMeta.acpSessionId,
              status: commitMeta.status,
              latestUserMsgId: commitMeta.latestUserMsgId,
              lastHandledUserMsgId: commitMeta.lastHandledUserMsgId,
              processingUserMsgId: commitMeta.processingUserMsgId,
              lastCanceledTurn: commitMeta.lastCanceledTurn,
              lastMessageAt: commitMeta.lastMessageAt,
            })
            .catch((rollbackError) => {
              this.deps.logger.error(
                `[${spec.sessionId}] Failed to restore meta after commit failure: ${formatErrorMessage(rollbackError)}`
              );
            });
          await this.deps.workspaceDocument
            .persistPendingChanges('session-edit-and-resend-rollback')
            .catch(() => {});
          throw error;
        }

        if (prepared) {
          agentClient.adoptPreparedSession(prepared);
        }
        runtime.acpSessionId = preparedSessionId;
        committed = true;
        try {
          const { collectReplacedPluginResults } = await import('../plugins/tool-result-history');
          await collectReplacedPluginResults(
            this.deps.workspaceDocument.pluginResultRepository,
            spec.sessionId,
            backend
          );
        } catch (error) {
          this.deps.logger.warn(
            `[${spec.sessionId}] Plugin artifact cleanup failed: ${formatErrorMessage(error)}`
          );
        }
        await this.deps.executionService.acceptInboxHumanInput({
          sessionId: spec.sessionId,
          inputId: spec.replacementUserTurnId,
          userId: spec.requestedByUserId,
          config: inputConfig,
        });
      } catch (error) {
        if (!committed) {
          await discardPrepared();
        }
        const message = formatErrorMessage(error);
        const code = message.includes('ACTIVE_AUTOMATION')
          ? 'ACTIVE_AUTOMATION'
          : message.includes('STALE_USER_TURN')
            ? 'STALE_USER_TURN'
            : message.includes('ACP_SESSION_UNAVAILABLE')
              ? 'ACP_SESSION_UNAVAILABLE'
              : message.includes('ACP_')
                ? 'ACP_FORK_FAILED'
                : 'HISTORY_WRITE_FAILED';
        this.deps.logger.error(`[${spec.sessionId}] Edit and resend failed: ${message}`);
        return sessionEditAndResendFailure(spec, code, message);
      }
    } catch (error) {
      if (!committed && ownsCreatedRuntime) {
        await discardPrepared();
      }
      const message = formatErrorMessage(error);
      this.deps.logger.error(`[${spec.sessionId}] ACP runtime restore failed: ${message}`);
      return sessionEditAndResendFailure(
        spec,
        message.includes('BOT_ACCESS_REVOKED')
          ? 'MACHINE_ACCESS_DENIED'
          : 'ACP_SESSION_UNAVAILABLE',
        message
      );
    } finally {
      releaseBarrier();
      // A watcher may have reached its final ownership check while the barrier
      // was held. Wake it on both success and failure so an unchanged old turn
      // or queue cannot remain pending without a new doc mutation.
      this.deps.enqueueDispatch(spec.sessionId);
    }

    if (!committed || !runtime || !preparedSessionId) {
      return sessionEditAndResendFailure(spec, 'INTERNAL_ERROR', 'Replacement was not committed.');
    }
    if (oldAcpSessionId && oldAcpSessionId !== preparedSessionId) {
      void runtime.agentClient?.closeDetachedSession(oldAcpSessionId).catch((error: unknown) => {
        this.deps.logger.debug(
          `[${spec.sessionId}] Failed to close replaced ACP session: ${formatErrorMessage(error)}`
        );
      });
    }
    return this.success(spec);
  }

  private buildReplacementInputConfig(
    meta: SessionMeta,
    original: SessionTurn,
    replacement: SessionTurnInputConfig,
    preparedSessionId: ACPSessionId
  ): SessionTurnInputConfig {
    return {
      ...normalizeSessionTurnInputConfig(original.inputConfig),
      ...replacement,
      ...(readSessionBotContextKind(meta) === 'collab_request' ? { mcpServerIds: [] } : {}),
      ...(meta.agentConfigId ? { agentConfigId: meta.agentConfigId } : {}),
      cliType: meta.cliType,
      agentType: meta.agentType,
      resume: preparedSessionId,
    };
  }

  private async getOrRestoreRuntime(
    meta: SessionMeta,
    requestedByUserId: string,
    mcpServerIds: McpServerId[],
    memory: MemoryBinding | undefined,
    options: { requireResume: boolean }
  ): Promise<{ runtime: ISession; ownsCreatedRuntime: boolean }> {
    const existing = this.deps.sessionManager.getSession(meta.id);
    if (existing) return { runtime: existing, ownsCreatedRuntime: false };
    if (!meta.agentConfigId) {
      throw new Error('The session agent configuration is unavailable.');
    }
    if (options.requireResume && !meta.acpSessionId) {
      throw new Error('The session has no resumable ACP runtime identity.');
    }
    await assertBotSessionExecutionAccess(
      this.deps.workspaceDocument.repo,
      this.deps.workspaceId as WorkspaceId,
      meta,
      requestedByUserId
    );
    const isCollabRequest = readSessionBotContextKind(meta) === 'collab_request';
    const [agentConfig, user, botBootstrap] = await Promise.all([
      this.deps.workspaceDocument.getAgentConfigById(meta.agentConfigId, meta.machineId),
      this.deps.userResolver.resolve(requestedByUserId),
      resolveBotSessionBootstrap(
        this.deps.workspaceDocument.repo,
        this.deps.workspaceId as WorkspaceId,
        meta,
        {
          readMemoryBootstrap: this.deps.readMemoryBootstrap,
          listConnectedChannels: this.deps.listBotConnectedChannels,
          requesterUserId: requestedByUserId,
          explicitMemory: memory,
        }
      ),
    ]);
    if (!agentConfig) {
      throw new Error('The session agent configuration is unavailable.');
    }
    const residentAfterResolve = this.deps.sessionManager.getSession(meta.id);
    if (residentAfterResolve) {
      return { runtime: residentAfterResolve, ownsCreatedRuntime: false };
    }
    const effectiveMemory = resolveEffectiveTurnMemoryBinding({
      isBot: isBotSession(meta),
      isCollabRequest,
      explicitMemory: memory,
      defaultMemory: botBootstrap.defaultMemory,
    });
    const hadPendingCreate = Boolean(this.deps.sessionManager.getPendingSession?.(meta.id));
    const runtime = await this.deps.sessionManager.createSession(
      {
        workspaceId: this.deps.workspaceId as never,
        requesterUserId: requestedByUserId,
        machineId: meta.machineId,
        agentConfigId: meta.agentConfigId,
        agentCliType: meta.cliType,
        agentType: meta.agentType,
        systemPrompt: botBootstrap.systemPrompt,
        exposeBotTools: botBootstrap.exposeBotTools,
        memory: effectiveMemory,
        mcpServerIds: isCollabRequest ? [] : mcpServerIds,
        customAcp: agentConfig.customAcp,
        runtimeOverrides: agentConfig.runtimeOverrides,
        magpieGatewayUrl: agentConfig.magpieGatewayUrl,
        env: agentConfig.env,
        project: meta.project,
        sessionId: meta.id,
        assumeDocExisting: true,
        resume: true,
        title: meta.title,
        githubRepo: meta.repoFullName,
        branch: meta.baseBranch,
        restoreBranchName: meta.branchName,
        parentSessionId: meta.parentSessionId,
        userName: user.name,
        userEmail: user.email,
      },
      {
        ...(options.requireResume && meta.acpSessionId
          ? { resumeSessionId: meta.acpSessionId }
          : {}),
        deferAcpSessionIdPersistence: true,
      }
    );
    return { runtime, ownsCreatedRuntime: !options.requireResume && !hadPendingCreate };
  }

  private async closePrepared(runtime: ISession, sessionId: ACPSessionId): Promise<void> {
    await runtime.agentClient?.closeDetachedSession(sessionId).catch(() => false);
  }

  private success(spec: SessionEditAndResendInput): SessionEditAndResendResponse {
    return {
      type: 'session/edit-and-resend_response',
      sessionId: spec.sessionId,
      replacementUserTurnId: spec.replacementUserTurnId,
      success: true,
    };
  }
}
