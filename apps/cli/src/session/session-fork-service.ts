import { toShared } from '@/platform/process-options';
import {
  getServerNow,
  isAgentSwitchedEntry,
  isWorktreeBackedForkSource,
  resolveForkableAcpOrigin,
  resolvePendingAgentSwitchHandover,
  resolveSessionAcpRuntimeConfig,
  resolveSessionConversationConfig,
  getSessionRoomId,
  isBotSession,
  isLoroRepoDocDeleted,
  readSessionBotContextKind,
  SessionId,
  LEGACY_SESSION_HISTORY_BACKEND,
  sessionForkFailure,
  SessionStatusFactory,
  type AgentConfigId,
  type MachineId,
  type MemoryBinding,
  type MessageContent,
  type SessionForkErrorCode,
  type SessionForkResponse,
  type SessionForkSpec,
  type SessionForkOperation,
  type SessionHistoryInput,
  type SessionAcpRuntimeConfigSnapshot,
  type SessionMeta,
  type SessionPendingAcpFork,
  type ProjectRef,
  type WorkspaceId,
  resolveSessionMcpSelection,
} from '@lody/shared';
import type { Logger } from '@/utils/logger';
import {
  assertBotSessionExecutionAccess,
  resolveBotSessionBootstrap,
  resolveEffectiveTurnMemoryBinding,
  type BotSessionBootstrap,
  type BotConnectedChannelsReader,
  type MemoryBootstrapReader,
} from '@/bot/bot-catalog';
import { formatErrorMessage } from '@/utils/format-error';
import { runCommandTextLegacy } from '@lody/shared/node/process';

import { mapWithConcurrency } from '@/lib/bounded-concurrency';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import type {
  ForkWorktreeCleanupConfig,
  ForkWorktreePrepareConfig,
  SessionManager,
} from './session-manager';
import type { SessionUserResolver } from './session-user-resolver';
import type { SessionConfig } from './types';
import { listAliveRoomIds } from '@/lib/loro/repo-existence';
import {
  withForkOperationLock,
  type SessionForkOperationMarker,
  type SessionForkOperationStore,
} from './session-fork-operation-store';
import { createSessionBackend, type SessionBackendForkSnapshot } from './session-backend';

type ForkWarning = SessionForkResponse['warnings'][number];

/** Recovery opens only store-listed docs; keep even that small fan-out bounded. */
const FORK_RECOVERY_CONCURRENCY = 4;

type ForkRuntimeConfig = Omit<SessionAcpRuntimeConfigSnapshot, 'acpSessionId' | 'revision'>;

/**
 * `requestedByUserId` names the account that owns the new Session (display and read
 * visibility). An encrypted fork also carries the verified signer's execution identity
 * (the machine owner's account or `e2ee-member:`), which every execution, credential
 * and access decision uses instead.
 */
export type SessionForkInput = SessionForkSpec & {
  executionRequesterUserId?: string;
  authorizeWorkflow?: () => Promise<void>;
};
const executionRequester = (spec: SessionForkInput) =>
  spec.executionRequesterUserId ?? spec.requestedByUserId;

type AcpForkStrategy =
  | { kind: 'deferred'; pendingAcpFork: SessionPendingAcpFork }
  | {
      kind: 'eager';
      sourceAcpSessionId: NonNullable<SessionMeta['acpSessionId']>;
      forkSessionTurnId?: string;
      user: { name: string; email: string };
    };

type ForkAcpCommitOutcome =
  | { kind: 'materialized'; acpSessionId: NonNullable<SessionMeta['acpSessionId']> }
  | { kind: 'deferred'; pendingAcpFork: SessionPendingAcpFork }
  | { kind: 'unrecovered' };

type WorktreeForkPreparedInput = {
  spec: SessionForkInput;
  source: SessionMeta;
  targetDoc: Awaited<ReturnType<LoroDocumentManager['getOrCreateSessionDoc']>>;
  targetMeta: SessionMeta;
  marker: SessionForkOperationMarker;
  historyResult: NonNullable<ReturnType<typeof cloneHistoryThroughTurn>>;
  sourceSnapshot: SessionBackendForkSnapshot;
  sourceRuntimeConfig?: ForkRuntimeConfig;
  agentConfig: NonNullable<Awaited<ReturnType<LoroDocumentManager['getAgentConfigById']>>>;
  operation: SessionForkOperation;
  acpStrategy: AcpForkStrategy;
  targetWorkdir?: string;
};

class SessionForkOperationError extends Error {
  constructor(
    readonly code: SessionForkErrorCode,
    message: string,
    readonly detail: unknown
  ) {
    super(message);
    this.name = 'SessionForkOperationError';
  }
}

function hasCommittedForkOrigin(meta: SessionMeta | undefined): boolean {
  return Boolean(meta?.acpSessionId || meta?.pendingAcpFork);
}

function isEmptyForkTarget(input: {
  meta: SessionMeta | undefined;
  operation: SessionForkOperation | undefined;
  historyRowCount: number;
}): boolean {
  const hasSessionMeta = typeof input.meta?.id === 'string' && input.meta.id.length > 0;
  return (
    !input.operation &&
    input.historyRowCount === 0 &&
    !hasCommittedForkOrigin(input.meta) &&
    !hasSessionMeta
  );
}

function buildForkTargetMetaBase(input: {
  id: SessionId;
  machineId: MachineId;
  createdAt: string;
  lastMessageAt: number;
  title: string;
  userId: string;
  status: SessionMeta['status'];
  cliType: SessionMeta['cliType'];
  agentType: SessionMeta['agentType'];
  historyBackend: SessionMeta['historyBackend'];
  agentConfigId: AgentConfigId;
}): SessionMeta {
  return {
    id: input.id,
    machineId: input.machineId,
    createdAt: input.createdAt,
    lastMessageAt: input.lastMessageAt,
    title: input.title,
    titleSource: 'generated',
    userId: input.userId,
    status: input.status,
    isArchived: false,
    cliType: input.cliType,
    agentType: input.agentType,
    // Fork snapshots are backend-specific; pin the target to the source backend.
    historyBackend: input.historyBackend ?? LEGACY_SESSION_HISTORY_BACKEND,
    agentConfigId: input.agentConfigId,
  };
}

function finalizeForkTargetMeta(
  base: SessionMeta,
  outcome: ForkAcpCommitOutcome,
  overrides: Partial<SessionMeta> = {}
): SessionMeta {
  const identityFields: Partial<SessionMeta> =
    outcome.kind === 'materialized'
      ? { acpSessionId: outcome.acpSessionId, pendingAcpFork: undefined }
      : outcome.kind === 'deferred'
        ? { acpSessionId: undefined, pendingAcpFork: outcome.pendingAcpFork }
        : {};
  return {
    ...base,
    ...overrides,
    ...identityFields,
    status: SessionStatusFactory.idle(),
  };
}

function buildForkWorktreeCleanupConfig(input: {
  sessionId: SessionId;
  project?: ProjectRef;
  branch?: string;
  workdir?: string;
}): ForkWorktreeCleanupConfig {
  return {
    sessionId: input.sessionId,
    project: input.project,
    branch: input.branch,
    ...(input.workdir ? { workdir: input.workdir } : {}),
  };
}

function rewriteAttachmentNamespace<T extends MessageContent>(
  item: T,
  sourceSessionId: SessionId
): T {
  if (item.type === 'image') {
    return {
      ...item,
      storageSessionId: item.storageSessionId ?? sourceSessionId,
    };
  }
  if (item.type === 'image_group') {
    return {
      ...item,
      images: item.images.map((image) => ({
        ...image,
        storageSessionId: image.storageSessionId ?? sourceSessionId,
      })),
    };
  }
  if (item.type === 'file') {
    return {
      ...item,
      storageSessionId: item.storageSessionId ?? sourceSessionId,
    };
  }
  return item;
}

export function cloneHistoryThroughTurn(
  history: SessionHistoryInput[],
  sourceTurnId: string,
  sourceSessionId: SessionId,
  sourceTitle: string,
  targetSessionId: SessionId,
  options: { allowActiveTurnSuffix?: boolean } = {}
): { history: SessionHistoryInput[]; warnings: ForkWarning[]; acpTurnId?: string } | null {
  const sourceIndex = history.findIndex((entry) => entry.id === sourceTurnId);
  if (sourceIndex < 0) return null;
  const sourceTurn = history[sourceIndex];
  if (!sourceTurn) return null;
  if (sourceTurn.role !== 'assistant' || sourceTurn.finished !== true) return null;
  // A persisted provider turn id makes an older completed assistant turn an exact
  // boundary. Without one, retain the legacy latest-completed-only rule.
  if (
    history.some(
      (entry, index) =>
        index > sourceIndex &&
        entry.role === 'assistant' &&
        (!options.allowActiveTurnSuffix || entry.finished === true) &&
        !sourceTurn.acpTurnId
    )
  )
    return null;

  const selected = history.slice(0, sourceIndex + 1);
  const warnings: ForkWarning[] = [];
  if (selected.some((entry) => (entry.fileDiff?.length ?? 0) > 0)) {
    warnings.push({
      code: 'HISTORICAL_TURN_DIFF_UNAVAILABLE',
      message: 'Historical turn diff evidence is not copied in this version.',
    });
  }
  if (
    selected.some((entry) =>
      (entry.items ?? []).some((item) => item.type === 'file' && item.transport === 'local')
    )
  ) {
    warnings.push({
      code: 'ATTACHMENT_UNAVAILABLE',
      message: 'Some local attachments remain linked to the source storage namespace.',
    });
  }

  const cloned = selected.map((entry) => ({
    ...entry,
    items: (entry.items ?? []).map((item) => rewriteAttachmentNamespace(item, sourceSessionId)),
    ...(entry.inputConfig?.inputBlocks
      ? {
          inputConfig: {
            ...entry.inputConfig,
            inputBlocks: entry.inputConfig.inputBlocks.map((block) =>
              rewriteAttachmentNamespace(block, sourceSessionId)
            ),
          },
        }
      : {}),
    fileDiff: [],
    sendStatus: undefined,
    status: entry.role === 'user' ? ('handled' as const) : entry.status,
    read: true,
  }));
  cloned.push({
    id: `session-fork-origin:${targetSessionId}`,
    timestamp: new Date(getServerNow()).toISOString(),
    role: 'system',
    fileDiff: [],
    finished: true,
    read: true,
    status: undefined,
    sendStatus: undefined,
    items: [
      {
        type: 'system_notice',
        name: 'session_fork_origin',
        meta: { sourceSessionId, sourceTurnId, sourceTitle },
      },
    ],
  });
  return { history: cloned, warnings, acpTurnId: sourceTurn.acpTurnId };
}

export class SessionForkService {
  private readonly inFlight = new Map<
    string,
    { spec: SessionForkInput; promise: Promise<SessionForkResponse> }
  >();
  /**
   * Operation ids this process is currently driving (accept → background saga).
   * This — never a timestamp — is how recovery tells a live fork from one
   * whose owning process died.
   */
  private readonly activeOperations = new Set<string>();

  constructor(
    private readonly deps: {
      workspaceDocument: LoroDocumentManager;
      sessionManager: SessionManager;
      userResolver: SessionUserResolver;
      logger: Logger;
      workspaceId: string;
      machineId: string;
      forkOperationStore: SessionForkOperationStore;
      isSourceBusy(sessionId: SessionId): boolean;
      inspectGitWorkdir?: (workdir: string) => Promise<{ dirty: boolean; headSha: string }>;
      resolveGitBranch?: (workdir: string) => Promise<string | undefined>;
      readMemoryBootstrap?: MemoryBootstrapReader;
      listBotConnectedChannels?: BotConnectedChannelsReader;
    }
  ) {}

  private logForkResponse(spec: SessionForkInput, response: SessionForkResponse): void {
    const outcome = response.success
      ? (response.disposition ?? 'completed')
      : response.disposition === 'confirmation-required'
        ? 'confirmation-required'
        : 'failed';
    const details = [
      `source=${spec.sourceSessionId}`,
      `target=${spec.targetSessionId}`,
      `outcome=${outcome}`,
      ...(response.operationId ? [`operationId=${response.operationId}`] : []),
      ...(response.error?.code ? [`code=${response.error.code}`] : []),
      ...(response.reason ? [`reason=${response.reason}`] : []),
    ].join(' ');
    this.deps.logger.debug(`[session-fork] session/fork ${details}`);
  }

  private async inspectExistingWorktreeTarget(
    targetSessionId: SessionId,
    targetMeta: SessionMeta | undefined
  ): Promise<{ operation: SessionForkOperation | undefined; historyRowCount: number }> {
    return await this.deps.workspaceDocument.readSessionDocTransiently(
      targetSessionId,
      async (targetDoc) => {
        const operation = targetDoc.getForkOperation();
        if (operation || hasCommittedForkOrigin(targetMeta)) {
          return { operation, historyRowCount: 0 };
        }
        const backend = await createSessionBackend(targetDoc, targetMeta);
        const history = await backend.readHistoryQuery();
        return { operation, historyRowCount: history.length };
      },
      { remoteSyncTimeoutMs: 0 }
    );
  }

  async fork(spec: SessionForkInput): Promise<SessionForkResponse> {
    if (spec.sourceSessionId.startsWith('ps1_') || spec.targetSessionId.startsWith('ps1_'))
      return sessionForkFailure(
        spec,
        'FORK_UNAVAILABLE',
        'Private conversations cannot be forked.'
      );
    const key = spec.targetSessionId;
    const existing = this.inFlight.get(key);
    if (existing) {
      if (
        existing.spec.sourceSessionId !== spec.sourceSessionId ||
        existing.spec.sourceTurnId !== spec.sourceTurnId ||
        existing.spec.requestedByUserId !== spec.requestedByUserId ||
        executionRequester(existing.spec) !== executionRequester(spec) ||
        existing.spec.targetContext?.kind !== spec.targetContext?.kind ||
        existing.spec.targetPlacement !== spec.targetPlacement
      ) {
        const failure = sessionForkFailure(
          spec,
          'TARGET_SESSION_CONFLICT',
          'Target session id is already reserved by another fork.'
        );
        this.logForkResponse(spec, failure);
        return failure;
      }
      return await existing.promise;
    }
    const operation = this.forkInner(spec)
      .then(
        (response) => {
          this.logForkResponse(spec, response);
          return response;
        },
        (error: unknown) => {
          this.deps.logger.debug(
            `[session-fork] session/fork failed source=${spec.sourceSessionId} target=${spec.targetSessionId} error=${formatErrorMessage(error)}`
          );
          throw error;
        }
      )
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, { spec, promise: operation });
    return await operation;
  }
  /**
   * Recover fork operations interrupted by a process restart.
   *
   * Discovery reads the machine-local operation store only (O(in-flight forks)).
   * Every candidate is re-read under `withForkOperationLock`, and liveness comes
   * from `activeOperations`, never from timestamps.
   */
  async recoverPendingForks(): Promise<void> {
    let markers: SessionForkOperationMarker[];
    try {
      markers = await this.deps.forkOperationStore.list();
    } catch (error) {
      this.deps.logger.error(
        `[session-fork] Failed to list fork operation markers: ${formatErrorMessage(error)}`
      );
      return;
    }
    const candidates = markers.filter(
      (marker) =>
        marker.workspaceId === this.deps.workspaceId && marker.machineId === this.deps.machineId
    );
    if (candidates.length === 0) {
      return;
    }

    const candidateRoomIds = new Set(
      candidates.map((marker) => getSessionRoomId(marker.targetSessionId as SessionId))
    );
    const aliveRoomIds = new Set(
      await listAliveRoomIds(this.deps.workspaceDocument, (roomId) =>
        candidateRoomIds.has(roomId)
      ).catch(() => [])
    );

    await mapWithConcurrency(candidates, FORK_RECOVERY_CONCURRENCY, async (candidate) => {
      const targetSessionId = candidate.targetSessionId as SessionId;
      try {
        await withForkOperationLock(targetSessionId, async () => {
          const marker = await this.deps.forkOperationStore.read(targetSessionId);
          if (!marker || marker.operationId !== candidate.operationId) {
            return;
          }
          if (
            marker.workspaceId !== this.deps.workspaceId ||
            marker.machineId !== this.deps.machineId
          ) {
            return;
          }
          if (this.activeOperations.has(marker.operationId)) {
            return;
          }
          await this.recoverForkCandidate(marker, aliveRoomIds);
        });
      } catch (error) {
        this.deps.logger.error(
          `[session-fork] Failed to recover fork ${candidate.operationId} (target=${targetSessionId}): ${formatErrorMessage(error)}`
        );
      }
    });
  }

  private async recoverForkCandidate(
    marker: SessionForkOperationMarker,
    aliveRoomIds: ReadonlySet<string>
  ): Promise<void> {
    const targetSessionId = marker.targetSessionId as SessionId;
    const roomId = getSessionRoomId(targetSessionId);
    if (!aliveRoomIds.has(roomId)) {
      await this.deps.forkOperationStore.clear(targetSessionId).catch(() => {});
      return;
    }

    const targetDoc = await this.deps.workspaceDocument
      .getOrCreateSessionDoc(targetSessionId, {
        historyBackend: marker.historyBackend ?? LEGACY_SESSION_HISTORY_BACKEND,
      })
      .catch(() => null);
    if (!targetDoc) {
      return;
    }
    const operation = targetDoc.getForkOperation();
    if (operation && operation.id !== marker.operationId) {
      return;
    }
    if (operation?.state === 'failed') {
      await this.deps.forkOperationStore.clear(targetSessionId).catch(() => {});
      return;
    }

    const targetMeta = await targetDoc.getMetaState();
    const targetBackend = await createSessionBackend(targetDoc, {
      historyBackend:
        targetMeta?.historyBackend ?? marker.historyBackend ?? LEGACY_SESSION_HISTORY_BACKEND,
    });
    const history = await targetBackend.readHistoryQuery();
    const hasOriginNotice = history.some((entry) =>
      (entry.items ?? []).some(
        (item) => item.type === 'system_notice' && item.name === 'session_fork_origin'
      )
    );
    if (!hasOriginNotice) {
      if (!operation) {
        await this.deps.forkOperationStore.clear(targetSessionId).catch(() => {});
        return;
      }
      await this.deps.sessionManager
        .cleanupForkWorktree(
          buildForkWorktreeCleanupConfig({
            sessionId: targetSessionId,
            project: marker.cleanup.project as ProjectRef,
            branch: marker.cleanup.branch,
            workdir: marker.cleanup.workdir,
          })
        )
        .catch(() => {});
      targetDoc.setForkOperation({
        ...operation,
        state: 'failed',
        error: {
          code: 'INTERNAL_ERROR',
          message: 'The worktree fork was interrupted by a machine restart. Please try again.',
        },
        updatedAt: new Date(getServerNow()).toISOString(),
      });
      try {
        await this.deps.workspaceDocument.persistPendingChanges('session-fork-rollback');
        await this.deps.forkOperationStore.clear(targetSessionId).catch(() => {});
      } catch {
        // Keep the marker so the next startup retries the compensation.
      }
      return;
    }

    const record = await this.deps.workspaceDocument.repo.getDocMeta(roomId);
    const meta = isLoroRepoDocDeleted(record)
      ? undefined
      : (record?.meta as SessionMeta | undefined);
    const committedOrigin = hasCommittedForkOrigin(meta);
    if (operation === undefined && committedOrigin) {
      await this.deps.forkOperationStore.clear(targetSessionId).catch(() => {});
      return;
    }
    if (operation) {
      targetDoc.setForkOperation(undefined);
    }
    if (!committedOrigin) {
      const baseMeta: SessionMeta = {
        ...buildForkTargetMetaBase({
          id: targetSessionId,
          machineId: marker.machineId as MachineId,
          createdAt: marker.createdAt,
          lastMessageAt: getServerNow(),
          title: marker.title,
          userId: marker.cleanup.requesterUserId,
          status: SessionStatusFactory.idle(),
          cliType: marker.cleanup.cliType,
          agentType: marker.cleanup.agentType,
          historyBackend: marker.historyBackend,
          agentConfigId: marker.cleanup.agentConfigId as AgentConfigId,
        }),
        project: marker.cleanup.project as ProjectRef,
        repoFullName: marker.cleanup.repoFullName,
        baseBranch: marker.cleanup.branch,
        ...(marker.branchName ? { branchName: marker.branchName } : {}),
        isWorktree: true,
      };
      const outcome: ForkAcpCommitOutcome = marker.pendingAcpFork
        ? { kind: 'deferred', pendingAcpFork: marker.pendingAcpFork }
        : { kind: 'unrecovered' };
      await this.deps.workspaceDocument.repo.upsertDocMeta(
        roomId,
        finalizeForkTargetMeta(baseMeta, outcome)
      );
    }
    try {
      await this.deps.workspaceDocument.persistPendingChanges('session-fork-commit');
      await this.deps.forkOperationStore.clear(targetSessionId).catch(() => {});
    } catch {
      // Keep the marker so the next startup retries; the repair is idempotent.
    }
  }

  private async forkInner(spec: SessionForkInput): Promise<SessionForkResponse> {
    const { sourceSessionId, targetSessionId } = spec;
    const sourceDoc = await this.deps.workspaceDocument.getOrCreateSessionDoc(sourceSessionId);
    const source = await sourceDoc.getMetaState();
    if (!source)
      return sessionForkFailure(spec, 'SOURCE_SESSION_NOT_FOUND', 'Source session was not found.');
    if (source.machineId !== this.deps.machineId) {
      return sessionForkFailure(
        spec,
        'MACHINE_ACCESS_DENIED',
        'Source session belongs to another machine.'
      );
    }
    if (source.isArchived) {
      return sessionForkFailure(
        spec,
        'SOURCE_SESSION_ARCHIVED',
        'Archived sessions cannot be forked.'
      );
    }
    try {
      await assertBotSessionExecutionAccess(
        this.deps.workspaceDocument.repo,
        this.deps.workspaceId as WorkspaceId,
        source,
        executionRequester(spec)
      );
    } catch (error) {
      return sessionForkFailure(spec, 'MACHINE_ACCESS_DENIED', formatErrorMessage(error));
    }
    const sourceBusy = this.deps.isSourceBusy(sourceSessionId);
    const forkOrigin = resolveForkableAcpOrigin(source);
    if (!forkOrigin || !source.agentConfigId) {
      return sessionForkFailure(
        spec,
        'FORK_UNAVAILABLE',
        'The source session has no forkable ACP runtime identity.'
      );
    }
    const sourceAcpSessionId = forkOrigin.acpSessionId;
    const sourceRuntime = this.deps.sessionManager.getSession(sourceSessionId);
    const reusedUser = sourceRuntime?.getGitIdentityForUser?.(executionRequester(spec));

    const targetRoomId = getSessionRoomId(targetSessionId);
    const worktreeFork = spec.targetContext?.kind === 'new-worktree';
    const standaloneFork = spec.targetContext?.kind === 'new-session';
    let standaloneRootParent: SessionMeta | undefined;
    if (standaloneFork) {
      if (spec.targetPlacement) {
        return sessionForkFailure(
          spec,
          'FORK_UNAVAILABLE',
          'A standalone fork cannot use child-session placement.'
        );
      }
      if (source.parentSessionId) {
        const parentRecord = await this.deps.workspaceDocument.repo.getDocMeta(
          getSessionRoomId(source.parentSessionId)
        );
        if (!parentRecord || isLoroRepoDocDeleted(parentRecord)) {
          return sessionForkFailure(
            spec,
            'FORK_UNAVAILABLE',
            'The parent session is unavailable for a standalone fork.'
          );
        }
        standaloneRootParent = parentRecord.meta as SessionMeta | undefined;
        if (!standaloneRootParent) {
          return sessionForkFailure(
            spec,
            'FORK_UNAVAILABLE',
            'The parent session is unavailable for a standalone fork.'
          );
        }
      }
      if (isWorktreeBackedForkSource(source) || isWorktreeBackedForkSource(standaloneRootParent)) {
        return sessionForkFailure(
          spec,
          'FORK_UNAVAILABLE',
          'Worktree-backed sessions must fork into a new worktree rather than a standalone session.'
        );
      }
    }
    const sourceBackend = await createSessionBackend(sourceDoc, source);
    const [targetExisting, sourceSnapshot, agentConfig, sourceControlState] = await Promise.all([
      this.deps.workspaceDocument.repo.getDocMeta(targetRoomId),
      sourceBackend.captureForkSnapshot(),
      this.deps.workspaceDocument.getAgentConfigById(source.agentConfigId, source.machineId),
      sourceDoc.getDocState(),
    ]);
    const liveTarget =
      targetExisting && !('deletedAt' in targetExisting) ? targetExisting : undefined;
    let adoptEmptyWorktreeTarget = false;
    if (worktreeFork && liveTarget) {
      const targetMeta = liveTarget.meta as SessionMeta | undefined;
      const existingTarget = await this.inspectExistingWorktreeTarget(targetSessionId, targetMeta);
      const existingOperation = existingTarget.operation;
      if (existingOperation) {
        if (
          existingOperation.sourceSessionId !== sourceSessionId ||
          existingOperation.sourceTurnId !== spec.sourceTurnId ||
          existingOperation.requestedByUserId !== spec.requestedByUserId ||
          existingOperation.targetContext !== 'new-worktree'
        ) {
          return sessionForkFailure(
            spec,
            'TARGET_SESSION_CONFLICT',
            'Target session id is already reserved by another fork.'
          );
        }
        if (existingOperation.state === 'failed' && existingOperation.error) {
          return {
            ...sessionForkFailure(
              spec,
              existingOperation.error.code,
              existingOperation.error.message
            ),
            disposition: 'failed',
            operationId: existingOperation.id,
          };
        }
        return {
          type: 'session/fork_response',
          sourceSessionId,
          targetSessionId,
          success: true,
          partial: false,
          warnings: [],
          disposition: 'accepted',
          operationId: existingOperation.id,
        };
      }
      if (hasCommittedForkOrigin(targetMeta)) {
        return {
          type: 'session/fork_response',
          sourceSessionId,
          targetSessionId,
          success: true,
          partial: false,
          warnings: [],
          disposition: 'completed',
          operationId: `session-fork:${targetSessionId}`,
        };
      }
      if (
        isEmptyForkTarget({
          meta: targetMeta,
          operation: existingOperation,
          historyRowCount: existingTarget.historyRowCount,
        })
      ) {
        adoptEmptyWorktreeTarget = true;
      } else {
        return sessionForkFailure(
          spec,
          'TARGET_SESSION_CONFLICT',
          'Target session id already exists.'
        );
      }
    }
    if (liveTarget && !adoptEmptyWorktreeTarget) {
      return sessionForkFailure(
        spec,
        'TARGET_SESSION_CONFLICT',
        'Target session id already exists.'
      );
    }

    const sourceTitle = source.title?.trim() || 'Untitled session';
    const historyResult = cloneHistoryThroughTurn(
      [...sourceSnapshot.history],
      spec.sourceTurnId,
      sourceSessionId,
      sourceTitle,
      targetSessionId,
      { allowActiveTurnSuffix: sourceBusy }
    );
    if (!historyResult) {
      return sessionForkFailure(
        spec,
        'SOURCE_TURN_NOT_FORKABLE',
        'This assistant message has no ACP turn boundary.'
      );
    }
    const sourceTurnIndex = sourceSnapshot.history.findIndex(
      (entry) => entry.id === spec.sourceTurnId
    );
    const pendingHandover = resolvePendingAgentSwitchHandover(source);
    const pendingSwitchTurnIndex = pendingHandover
      ? sourceSnapshot.history.findIndex((entry) => entry.id === pendingHandover.triggerUserTurnId)
      : -1;
    const hasPendingSwitchAfterTurn =
      pendingHandover !== undefined &&
      sourceTurnIndex >= 0 &&
      (pendingSwitchTurnIndex < 0 || pendingSwitchTurnIndex > sourceTurnIndex);
    const hasAgentSwitchAfterTurn =
      (sourceTurnIndex >= 0 &&
        sourceSnapshot.history.slice(sourceTurnIndex + 1).some(isAgentSwitchedEntry)) ||
      hasPendingSwitchAfterTurn;
    if (hasAgentSwitchAfterTurn) {
      return sessionForkFailure(
        spec,
        'SOURCE_TURN_NOT_FORKABLE',
        'Cannot fork from a turn before an agent switch.'
      );
    }

    if (!agentConfig) {
      return sessionForkFailure(
        spec,
        'FORK_UNAVAILABLE',
        'The source agent configuration is unavailable.'
      );
    }

    const runtimeConfig = sourceControlState?.acpRuntimeConfig;
    const baseline = resolveSessionAcpRuntimeConfig(historyResult.history, [], runtimeConfig);
    const sourceRuntimeConfig: ForkRuntimeConfig | undefined =
      baseline && runtimeConfig?.acpSessionId === sourceAcpSessionId
        ? {
            basedOnUserTurnId: runtimeConfig.basedOnUserTurnId,
            modelId: baseline.modelId,
            modeId: baseline.modeId,
            configOptionValues: baseline.configOptionValues,
          }
        : undefined;
    // Clamp to floorTurnId when re-forking an unmaterialized deferred fork so
    // we never cross past the original fork boundary into later parent turns.
    const forkSessionTurnId = historyResult.acpTurnId ?? forkOrigin.floorTurnId;
    if (sourceBusy) {
      const sourceAgent = sourceRuntime?.agentClient;
      if (
        !sourceRuntime?.acpSessionId ||
        sourceRuntime.acpSessionId !== sourceAcpSessionId ||
        !sourceAgent?.supportsActiveTurnFork() ||
        !forkSessionTurnId
      ) {
        return sessionForkFailure(
          spec,
          'SOURCE_SESSION_BUSY',
          'The active agent cannot fork before its current turn.'
        );
      }
    }

    // Defer ACP spawn until the target's first dispatched turn whenever an exact
    // turn boundary exists and any live source runtime confirms `forkAtTurn`.
    const canDeferAcpFork =
      Boolean(forkSessionTurnId) &&
      (!sourceRuntime?.agentClient || sourceRuntime.agentClient.supportsActiveTurnFork());
    const acpStrategy: AcpForkStrategy =
      canDeferAcpFork && forkSessionTurnId
        ? {
            kind: 'deferred',
            pendingAcpFork: { sourceAcpSessionId, forkSessionTurnId },
          }
        : {
            kind: 'eager',
            sourceAcpSessionId,
            forkSessionTurnId,
            user: reusedUser ?? (await this.deps.userResolver.resolve(executionRequester(spec))),
          };

    if (worktreeFork) {
      return await this.acceptWorktreeFork({
        spec,
        source,
        sourceTitle,
        historyResult,
        sourceSnapshot,
        sourceRuntimeConfig,
        agentConfig,
        acpStrategy,
      });
    }

    return await this.executeSharedFork({
      spec,
      source,
      sourceTitle,
      historyResult,
      sourceSnapshot,
      sourceRuntimeConfig,
      agentConfig,
      acpStrategy,
      standalone: standaloneFork,
      rootParent: standaloneRootParent,
    });
  }

  private async resolveForkBootstrap(
    spec: SessionForkInput,
    source: SessionMeta,
    history: readonly SessionHistoryInput[]
  ): Promise<{
    botBootstrap: BotSessionBootstrap;
    memory: MemoryBinding | undefined;
    systemPrompt: string | undefined;
  }> {
    const isCollabRequest = readSessionBotContextKind(source) === 'collab_request';
    const explicitMemory = isCollabRequest
      ? undefined
      : resolveSessionConversationConfig(history).memory;
    const requesterUserId = executionRequester(spec);
    const botBootstrap = await resolveBotSessionBootstrap(
      this.deps.workspaceDocument.repo,
      this.deps.workspaceId as WorkspaceId,
      source,
      {
        readMemoryBootstrap: this.deps.readMemoryBootstrap,
        listConnectedChannels: this.deps.listBotConnectedChannels,
        requesterUserId,
        explicitMemory,
      }
    );
    const memory = resolveEffectiveTurnMemoryBinding({
      isBot: isBotSession(source),
      isCollabRequest,
      explicitMemory,
      defaultMemory: botBootstrap.defaultMemory,
    });
    return { botBootstrap, memory, systemPrompt: botBootstrap.systemPrompt };
  }

  private buildEagerForkSessionConfig(input: {
    spec: SessionForkInput;
    source: SessionMeta;
    targetMeta: SessionMeta;
    history: SessionHistoryInput[];
    botBootstrap: BotSessionBootstrap;
    memory: MemoryBinding | undefined;
    systemPrompt: string | undefined;
    agentConfig: NonNullable<Awaited<ReturnType<LoroDocumentManager['getAgentConfigById']>>>;
    user: { name: string; email: string };
    parentSessionId?: SessionId;
    worktree?: {
      project: ProjectRef | undefined;
      githubRepo: string | undefined;
      branch: string | undefined;
      startPoint?: string;
      workdir?: string;
    };
  }): SessionConfig {
    const {
      spec,
      source,
      targetMeta,
      history,
      botBootstrap,
      memory,
      systemPrompt,
      agentConfig,
      user,
      parentSessionId,
      worktree,
    } = input;
    return {
      workspaceId: this.deps.workspaceId as WorkspaceId,
      requesterUserId: executionRequester(spec),
      machineId: source.machineId,
      agentConfigId: source.agentConfigId,
      agentCliType: source.cliType,
      agentType: source.agentType,
      systemPrompt,
      exposeBotTools: botBootstrap.exposeBotTools,
      memory,
      mcpServerIds:
        readSessionBotContextKind(source) === 'collab_request'
          ? []
          : resolveSessionMcpSelection(history),
      customAcp: agentConfig.customAcp,
      runtimeOverrides: agentConfig.runtimeOverrides,
      magpieGatewayUrl: agentConfig.magpieGatewayUrl,
      env: agentConfig.env,
      project: worktree ? worktree.project : targetMeta.project,
      sessionId: spec.targetSessionId,
      assumeDocExisting: true,
      title: targetMeta.title,
      githubRepo: worktree ? worktree.githubRepo : source.repoFullName,
      branch: worktree ? worktree.branch : source.baseBranch,
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(worktree
        ? {
            worktreeStartPoint: worktree.startPoint,
            deferWorktreeMetaPersistence: true,
            ...(worktree.workdir ? { workdir: worktree.workdir } : {}),
          }
        : {}),
      userName: user.name,
      userEmail: user.email,
    };
  }

  private async commitForkTargetDoc(input: {
    targetSessionId: SessionId;
    targetDoc: Awaited<ReturnType<LoroDocumentManager['getOrCreateSessionDoc']>>;
    targetMeta: SessionMeta;
    outcome: Exclude<ForkAcpCommitOutcome, { kind: 'unrecovered' }>;
    sourceRuntimeConfig?: ForkRuntimeConfig;
    historyImport?: {
      sourceSnapshot: SessionBackendForkSnapshot;
      history: SessionHistoryInput[];
    };
    authorizeWorkflow?: () => Promise<void>;
    clearForkOperation?: boolean;
    metaOverrides?: Partial<SessionMeta>;
  }): Promise<void> {
    const targetRoomId = getSessionRoomId(input.targetSessionId);
    const targetBackend = await createSessionBackend(input.targetDoc, input.targetMeta);
    // Ordering contract: history BEFORE clearing forkOperation, meta LAST so a
    // durable `acpSessionId` or `pendingAcpFork` implies doc writes landed too.
    if (input.authorizeWorkflow) await input.authorizeWorkflow();
    if (input.historyImport) {
      await targetBackend.importForkHistory(
        input.historyImport.sourceSnapshot,
        input.historyImport.history
      );
    }
    if (input.sourceRuntimeConfig) {
      const patchAcpSessionId =
        input.outcome.kind === 'materialized'
          ? input.outcome.acpSessionId
          : input.outcome.pendingAcpFork.sourceAcpSessionId;
      await targetBackend.applyAcpRuntimeConfigPatch(input.sourceRuntimeConfig.basedOnUserTurnId, {
        ...input.sourceRuntimeConfig,
        acpSessionId: patchAcpSessionId,
      });
    }
    if (input.clearForkOperation) {
      input.targetDoc.setForkOperation(undefined);
    }
    if (input.authorizeWorkflow) await input.authorizeWorkflow();
    await this.deps.workspaceDocument.repo.upsertDocMeta(
      targetRoomId,
      finalizeForkTargetMeta(input.targetMeta, input.outcome, input.metaOverrides)
    );
    if (input.authorizeWorkflow) await input.authorizeWorkflow();
    await this.deps.workspaceDocument.persistPendingChanges('session-fork-commit');
  }

  private async acceptWorktreeFork(input: {
    spec: SessionForkInput;
    source: SessionMeta;
    sourceTitle: string;
    historyResult: NonNullable<ReturnType<typeof cloneHistoryThroughTurn>>;
    sourceSnapshot: SessionBackendForkSnapshot;
    sourceRuntimeConfig?: ForkRuntimeConfig;
    agentConfig: NonNullable<Awaited<ReturnType<LoroDocumentManager['getAgentConfigById']>>>;
    acpStrategy: AcpForkStrategy;
  }): Promise<SessionForkResponse> {
    const { spec, source, sourceTitle, acpStrategy } = input;
    const { sourceSessionId, targetSessionId } = spec;
    if (
      !source.project ||
      (source.project.kind !== 'local' &&
        source.project.kind !== 'github' &&
        source.project.kind !== 'gitlab')
    ) {
      return sessionForkFailure(
        spec,
        'SOURCE_PROJECT_NOT_WORKTREE_CAPABLE',
        'This session is not attached to a Git worktree-capable project.'
      );
    }
    let sourceWorkdir: string;
    try {
      sourceWorkdir = await this.deps.sessionManager.resolveSessionWorkdir(sourceSessionId);
    } catch (error) {
      return sessionForkFailure(
        spec,
        'SOURCE_PROJECT_NOT_WORKTREE_CAPABLE',
        error instanceof Error ? error.message : 'The source workspace is unavailable.'
      );
    }
    let sourceWasDirty: boolean;
    let capturedHeadSha: string;
    try {
      const gitState = await (this.deps.inspectGitWorkdir
        ? this.deps.inspectGitWorkdir(sourceWorkdir)
        : this.inspectGitWorkdir(sourceWorkdir));
      sourceWasDirty = gitState.dirty;
      if (
        sourceWasDirty &&
        !(
          spec.targetContext?.kind === 'new-worktree' &&
          spec.targetContext.acknowledgeDirtySource === true
        )
      ) {
        return {
          ...sessionForkFailure(
            spec,
            'SOURCE_WORKTREE_DIRTY',
            'Uncommitted and untracked files will not be copied to the new worktree.'
          ),
          disposition: 'confirmation-required',
          reason: 'SOURCE_WORKTREE_DIRTY',
        };
      }
      capturedHeadSha = gitState.headSha;
      if (!/^[0-9a-f]{40,64}$/u.test(capturedHeadSha)) {
        throw new Error('Git returned an invalid commit id.');
      }
    } catch (error) {
      return sessionForkFailure(
        spec,
        'SOURCE_HEAD_UNAVAILABLE',
        error instanceof Error ? error.message : 'The source HEAD could not be captured.'
      );
    }

    const now = getServerNow();
    const nowIso = new Date(now).toISOString();
    const operation: SessionForkOperation = {
      id: `session-fork:${targetSessionId}`,
      sourceSessionId,
      sourceTurnId: spec.sourceTurnId,
      requestedByUserId: spec.requestedByUserId,
      targetContext: 'new-worktree',
      capturedHeadSha,
      sourceWasDirty,
      state: 'preparing',
      phase: 'preparing-worktree',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const targetProject: ProjectRef =
      source.project.kind === 'local' ? { ...source.project, useWorktree: true } : source.project;
    const targetRepoFullName =
      source.repoFullName ??
      (targetProject.kind === 'github'
        ? targetProject.repoFullName
        : targetProject.kind === 'local'
          ? targetProject.githubRepoFullName
          : undefined);
    const targetWorkdir =
      targetProject.kind === 'local'
        ? await this.deps.sessionManager.resolveLocalProjectRootPath(targetProject.localProjectId)
        : undefined;
    if (targetProject.kind === 'local' && !targetWorkdir) {
      return sessionForkFailure(
        spec,
        'SOURCE_PROJECT_NOT_WORKTREE_CAPABLE',
        'The local project root is unavailable on this machine.'
      );
    }
    const branch = source.branchName ?? source.baseBranch;
    const targetMeta: SessionMeta = {
      ...buildForkTargetMetaBase({
        id: targetSessionId,
        machineId: source.machineId,
        createdAt: nowIso,
        lastMessageAt: now,
        title: sourceTitle,
        userId: spec.requestedByUserId,
        status: SessionStatusFactory.initializing(undefined, 'Creating fork worktree'),
        cliType: source.cliType,
        agentType: source.agentType,
        historyBackend: source.historyBackend,
        agentConfigId: source.agentConfigId!,
      }),
      project: targetProject,
      repoFullName: targetRepoFullName,
      baseBranch: branch,
      isWorktree: true,
      ...(source.bot ? { bot: source.bot } : {}),
    };
    const marker: SessionForkOperationMarker = {
      version: 1,
      workspaceId: this.deps.workspaceId,
      machineId: this.deps.machineId,
      targetSessionId,
      operationId: operation.id,
      createdAt: operation.createdAt,
      title: sourceTitle,
      historyBackend: targetMeta.historyBackend,
      ...(acpStrategy.kind === 'deferred' ? { pendingAcpFork: acpStrategy.pendingAcpFork } : {}),
      cleanup: {
        project: targetProject,
        ...(targetRepoFullName ? { repoFullName: targetRepoFullName } : {}),
        ...(branch ? { branch } : {}),
        ...(targetWorkdir ? { workdir: targetWorkdir } : {}),
        requesterUserId: executionRequester(spec),
        agentConfigId: source.agentConfigId!,
        cliType: source.cliType,
        agentType: source.agentType,
      },
    };
    // Fail-closed: record the recovery marker before the target doc exists.
    const acceptFailure = await withForkOperationLock(targetSessionId, async () => {
      try {
        await this.deps.forkOperationStore.record(marker);
      } catch (error) {
        return sessionForkFailure(
          spec,
          'TARGET_WRITE_FAILED',
          error instanceof Error ? error.message : 'The fork operation could not be persisted.'
        );
      }
      this.activeOperations.add(operation.id);
      let doc: WorktreeForkPreparedInput['targetDoc'] | undefined;
      try {
        doc = await this.deps.workspaceDocument.getOrCreateSessionDoc(targetSessionId, {
          historyBackend: targetMeta.historyBackend,
        });
        doc.setForkOperation(operation);
        await this.deps.workspaceDocument.persistPendingChanges('session-fork-prepare');
      } catch (error) {
        doc?.setForkOperation(undefined);
        this.activeOperations.delete(operation.id);
        await this.deps.forkOperationStore.clear(targetSessionId).catch(() => {});
        return sessionForkFailure(
          spec,
          'TARGET_WRITE_FAILED',
          error instanceof Error ? error.message : 'The fork operation could not be persisted.'
        );
      }
      return undefined;
    });
    if (acceptFailure) {
      return acceptFailure;
    }
    const targetDoc = await this.deps.workspaceDocument.getOrCreateSessionDoc(targetSessionId, {
      historyBackend: targetMeta.historyBackend,
    });

    const preparedInput: WorktreeForkPreparedInput = {
      spec,
      source,
      targetDoc,
      targetMeta,
      marker,
      historyResult: input.historyResult,
      sourceSnapshot: input.sourceSnapshot,
      sourceRuntimeConfig: input.sourceRuntimeConfig,
      agentConfig: input.agentConfig,
      operation,
      acpStrategy,
      ...(targetWorkdir ? { targetWorkdir } : {}),
    };
    setImmediate(() => {
      void this.executeWorktreeFork(preparedInput);
    });
    return {
      type: 'session/fork_response',
      sourceSessionId,
      targetSessionId,
      success: true,
      partial: false,
      warnings: [],
      disposition: 'accepted',
      operationId: operation.id,
    };
  }

  private async executeSharedFork(input: {
    spec: SessionForkInput;
    source: SessionMeta;
    sourceTitle: string;
    historyResult: NonNullable<ReturnType<typeof cloneHistoryThroughTurn>>;
    sourceSnapshot: SessionBackendForkSnapshot;
    sourceRuntimeConfig?: ForkRuntimeConfig;
    agentConfig: NonNullable<Awaited<ReturnType<LoroDocumentManager['getAgentConfigById']>>>;
    acpStrategy: AcpForkStrategy;
    standalone?: boolean;
    rootParent?: SessionMeta;
  }): Promise<SessionForkResponse> {
    const {
      spec,
      source,
      sourceTitle,
      historyResult,
      sourceSnapshot,
      sourceRuntimeConfig,
      agentConfig,
      acpStrategy,
      standalone = false,
      rootParent,
    } = input;
    const { targetSessionId } = spec;
    const targetRoomId = getSessionRoomId(targetSessionId);
    const now = getServerNow();
    const parentSessionId = standalone ? undefined : (source.parentSessionId ?? source.id);
    const inheritedProject = standalone ? (rootParent?.project ?? source.project) : source.project;
    const targetMeta: SessionMeta = {
      ...buildForkTargetMetaBase({
        id: targetSessionId,
        machineId: source.machineId,
        createdAt: new Date(now).toISOString(),
        lastMessageAt: now,
        title: sourceTitle,
        userId: spec.requestedByUserId,
        status:
          acpStrategy.kind === 'deferred'
            ? SessionStatusFactory.idle()
            : SessionStatusFactory.initializing(),
        cliType: source.cliType,
        agentType: source.agentType,
        historyBackend: source.historyBackend,
        agentConfigId: source.agentConfigId!,
      }),
      ...(source.bot ? { bot: source.bot } : {}),
      project: inheritedProject,
      repoFullName: source.repoFullName,
      baseBranch: source.baseBranch,
      branchName: source.branchName,
      ...(standalone ? {} : { isWorktree: source.isWorktree }),
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(spec.authorizeWorkflow
        ? { agentRoleId: source.agentRoleId, agentRoleRevision: source.agentRoleRevision }
        : {}),
      ...(!standalone && spec.targetPlacement
        ? { childSessionPlacement: spec.targetPlacement }
        : {}),
    };

    if (spec.authorizeWorkflow) await spec.authorizeWorkflow();
    let targetPrepared = false;
    try {
      if (acpStrategy.kind === 'deferred') {
        const targetDoc = await this.deps.workspaceDocument.getOrCreateSessionDoc(targetSessionId, {
          historyBackend: targetMeta.historyBackend,
        });
        await this.commitForkTargetDoc({
          authorizeWorkflow: spec.authorizeWorkflow,
          targetSessionId,
          targetDoc,
          targetMeta,
          outcome: { kind: 'deferred', pendingAcpFork: acpStrategy.pendingAcpFork },
          sourceRuntimeConfig,
          historyImport: { sourceSnapshot, history: historyResult.history },
        });
        return {
          type: 'session/fork_response',
          sourceSessionId: spec.sourceSessionId,
          targetSessionId,
          success: true,
          disposition: 'completed',
          partial: historyResult.warnings.length > 0,
          warnings: historyResult.warnings,
        };
      }

      await this.deps.workspaceDocument.repo.upsertDocMeta(targetRoomId, targetMeta);
      const targetDoc = await this.deps.workspaceDocument.getOrCreateSessionDoc(targetSessionId, {
        historyBackend: targetMeta.historyBackend,
      });
      await this.deps.workspaceDocument.persistPendingChanges('session-fork-prepare');
      targetPrepared = true;

      if (spec.authorizeWorkflow) await spec.authorizeWorkflow();
      const targetBackend = await createSessionBackend(targetDoc, targetMeta);
      // Shared eager forks run no worktree setup scripts, so history import can
      // overlap with ACP process startup + `unstable_forkSession`. Cancel the
      // in-flight ACP create immediately if local history import fails first.
      let acpFailedFirst = false;
      let historyTriggeredCancel = false;
      await assertBotSessionExecutionAccess(
        this.deps.workspaceDocument.repo,
        this.deps.workspaceId as WorkspaceId,
        source,
        executionRequester(spec)
      );
      const { botBootstrap, memory, systemPrompt } = await this.resolveForkBootstrap(
        spec,
        source,
        historyResult.history
      );
      const acpPromise = this.deps.sessionManager
        .createSession(
          this.buildEagerForkSessionConfig({
            spec,
            source,
            targetMeta,
            history: historyResult.history,
            botBootstrap,
            memory,
            systemPrompt,
            agentConfig,
            user: acpStrategy.user,
            parentSessionId,
          }),
          {
            forkSessionId: acpStrategy.sourceAcpSessionId,
            forkSessionTurnId: acpStrategy.forkSessionTurnId,
            deferAcpSessionIdPersistence: true,
          }
        )
        .catch((error) => {
          if (!historyTriggeredCancel) acpFailedFirst = true;
          throw error;
        });
      const historyImportPromise = targetBackend
        .importForkHistory(sourceSnapshot, historyResult.history)
        .catch((error) => {
          if (!acpFailedFirst) {
            historyTriggeredCancel = true;
            void this.deps.sessionManager
              .requestSessionTerminate?.(targetSessionId, true)
              ?.catch(() => {});
          }
          throw error;
        });
      const [acpResult, historyImportResult] = await Promise.allSettled([
        acpPromise,
        historyImportPromise,
      ]);
      if (acpResult.status === 'rejected' && !historyTriggeredCancel) {
        throw new SessionForkOperationError(
          'ACP_FORK_FAILED',
          'The ACP session could not be forked.',
          acpResult.reason
        );
      }
      if (historyImportResult.status === 'rejected') {
        throw new SessionForkOperationError(
          'TARGET_WRITE_FAILED',
          'The forked session could not be saved locally.',
          historyImportResult.reason
        );
      }
      const targetSession = this.deps.sessionManager.getSession(targetSessionId);
      if (!targetSession?.acpSessionId) {
        throw new SessionForkOperationError(
          'ACP_FORK_FAILED',
          'The ACP fork did not return a target session id.',
          null
        );
      }
      try {
        if (spec.authorizeWorkflow) await spec.authorizeWorkflow();
        await this.commitForkTargetDoc({
          authorizeWorkflow: spec.authorizeWorkflow,
          targetSessionId,
          targetDoc,
          targetMeta,
          outcome: { kind: 'materialized', acpSessionId: targetSession.acpSessionId },
          sourceRuntimeConfig,
        });
      } catch (error) {
        throw new SessionForkOperationError(
          'TARGET_WRITE_FAILED',
          'The forked session could not be saved locally.',
          error
        );
      }
      return {
        type: 'session/fork_response',
        sourceSessionId: spec.sourceSessionId,
        targetSessionId,
        success: true,
        disposition: 'completed',
        partial: historyResult.warnings.length > 0,
        warnings: historyResult.warnings,
      };
    } catch (error) {
      if (targetPrepared) {
        await this.deps.sessionManager.terminateSession(targetSessionId, true).catch(() => {});
      }
      await this.deps.workspaceDocument.repo.deleteDoc(targetRoomId).catch(() => {});
      await this.deps.workspaceDocument
        .persistPendingChanges('session-fork-rollback')
        .catch(() => {});
      const publicError =
        error instanceof SessionForkOperationError
          ? error
          : new SessionForkOperationError(
              'TARGET_WRITE_FAILED',
              'The fork target could not be prepared locally.',
              error
            );
      const detail = publicError.detail ?? error;
      this.deps.logger.error(
        `[${spec.sourceSessionId}] ACP session fork failed: ${
          detail instanceof Error ? detail.message : String(detail)
        }`
      );
      return sessionForkFailure(spec, publicError.code, publicError.message);
    }
  }

  private async inspectGitWorkdir(workdir: string): Promise<{ dirty: boolean; headSha: string }> {
    const status = await runCommandTextLegacy(
      {
        command: 'git',
        args: ['status', '--porcelain'],
        cwd: workdir,
        timeout: 10_000,
        check: 'exit-0',
      },
      toShared()
    );
    const head = await runCommandTextLegacy(
      {
        command: 'git',
        args: ['rev-parse', '--verify', 'HEAD^{commit}'],
        cwd: workdir,
        timeout: 10_000,
        check: 'exit-0',
      },
      toShared()
    );
    return { dirty: status.stdout.trim().length > 0, headSha: head.stdout.trim() };
  }

  private async resolveWorktreeBranch(
    workdir: string,
    fallbackBranch: string | undefined
  ): Promise<string | undefined> {
    const resolved = this.deps.resolveGitBranch
      ? await this.deps.resolveGitBranch(workdir)
      : (
          await runCommandTextLegacy(
            {
              command: 'git',
              args: ['branch', '--show-current'],
              cwd: workdir,
              timeout: 10_000,
              check: 'exit-0',
            },
            toShared()
          )
        ).stdout.trim() || undefined;
    return resolved ?? fallbackBranch;
  }

  private async executeWorktreeFork(input: WorktreeForkPreparedInput): Promise<void> {
    const {
      spec,
      source,
      targetDoc,
      targetMeta,
      marker,
      historyResult,
      sourceSnapshot,
      sourceRuntimeConfig,
      agentConfig,
      operation,
      acpStrategy,
      targetWorkdir,
    } = input;
    const targetSessionId = spec.targetSessionId;
    const branch = source.branchName ?? source.baseBranch;
    const cleanupConfig = buildForkWorktreeCleanupConfig({
      sessionId: targetSessionId,
      project: targetMeta.project,
      branch,
      workdir: targetWorkdir,
    });
    try {
      let outcome: Exclude<ForkAcpCommitOutcome, { kind: 'unrecovered' }>;
      let sessionWorkdir: string;
      let preparedBranchName: string | undefined;
      if (acpStrategy.kind === 'deferred') {
        const prepareConfig: ForkWorktreePrepareConfig = {
          workspaceId: this.deps.workspaceId as WorkspaceId,
          requesterUserId: executionRequester(spec),
          machineId: source.machineId,
          project: targetMeta.project,
          sessionId: targetSessionId,
          githubRepo: targetMeta.repoFullName,
          branch,
          worktreeStartPoint: operation.capturedHeadSha,
          deferWorktreeMetaPersistence: true,
          env: agentConfig.env,
          ...(targetWorkdir ? { workdir: targetWorkdir } : {}),
        };
        const prepared = await this.deps.sessionManager.prepareForkWorktree(prepareConfig);
        sessionWorkdir = prepared.workdir;
        preparedBranchName = prepared.branchName;
        outcome = { kind: 'deferred', pendingAcpFork: acpStrategy.pendingAcpFork };
      } else {
        await assertBotSessionExecutionAccess(
          this.deps.workspaceDocument.repo,
          this.deps.workspaceId as WorkspaceId,
          source,
          executionRequester(spec)
        );
        const { botBootstrap, memory, systemPrompt } = await this.resolveForkBootstrap(
          spec,
          source,
          historyResult.history
        );
        await this.deps.sessionManager.createSession(
          this.buildEagerForkSessionConfig({
            spec,
            source,
            targetMeta,
            history: historyResult.history,
            botBootstrap,
            memory,
            systemPrompt,
            agentConfig,
            user: acpStrategy.user,
            worktree: {
              project: targetMeta.project,
              githubRepo: targetMeta.repoFullName,
              branch,
              startPoint: operation.capturedHeadSha,
              workdir: targetWorkdir,
            },
          }),
          {
            forkSessionId: acpStrategy.sourceAcpSessionId,
            forkSessionTurnId: acpStrategy.forkSessionTurnId,
            deferAcpSessionIdPersistence: true,
          }
        );
        const targetSession = this.deps.sessionManager.getSession(targetSessionId);
        if (!targetSession?.acpSessionId) {
          throw new SessionForkOperationError(
            'ACP_FORK_FAILED',
            'The ACP fork did not return a target session id.',
            null
          );
        }
        sessionWorkdir = targetSession.getWorkdir();
        outcome = { kind: 'materialized', acpSessionId: targetSession.acpSessionId };
      }
      const branchName =
        preparedBranchName ??
        (await this.resolveWorktreeBranch(sessionWorkdir, targetMeta.baseBranch));
      // Record the real branch name so a crash inside the commit block can
      // still republish complete meta from the marker.
      await withForkOperationLock(targetSessionId, async () => {
        await this.deps.forkOperationStore.record({ ...marker, branchName }).catch(() => {});
      });
      await withForkOperationLock(targetSessionId, async () => {
        targetDoc.setForkOperation({
          ...operation,
          phase: 'committing',
          updatedAt: new Date(getServerNow()).toISOString(),
        });
        await this.commitForkTargetDoc({
          authorizeWorkflow: spec.authorizeWorkflow,
          targetSessionId,
          targetDoc,
          targetMeta,
          outcome,
          sourceRuntimeConfig,
          historyImport: { sourceSnapshot, history: historyResult.history },
          clearForkOperation: true,
          metaOverrides: { branchName },
        });
        await this.deps.forkOperationStore.clear(targetSessionId).catch(() => {});
      });
    } catch (error) {
      await this.deps.sessionManager.terminateSession(targetSessionId, true).catch(() => {});
      await this.deps.sessionManager
        .cleanupForkWorktree(cleanupConfig)
        .catch((cleanupError: unknown) => {
          this.deps.logger.error(
            `[${targetSessionId}] Failed to compensate fork worktree: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`
          );
        });
      const publicError =
        error instanceof SessionForkOperationError
          ? error
          : new SessionForkOperationError(
              'WORKTREE_CREATE_FAILED',
              'The new worktree session could not be created.',
              error
            );
      await withForkOperationLock(targetSessionId, async () => {
        targetDoc.setForkOperation({
          ...operation,
          state: 'failed',
          error: { code: publicError.code, message: publicError.message },
          updatedAt: new Date(getServerNow()).toISOString(),
        });
        try {
          await this.deps.workspaceDocument.persistPendingChanges('session-fork-rollback');
          await this.deps.forkOperationStore.clear(targetSessionId).catch(() => {});
        } catch {
          // Keep the marker so the next startup re-runs compensation.
        }
      });
      this.deps.logger.error(
        `[${spec.sourceSessionId}] Worktree session fork failed: ${
          publicError.detail instanceof Error
            ? publicError.detail.message
            : String(publicError.detail ?? error)
        }`
      );
      return;
    } finally {
      this.activeOperations.delete(operation.id);
    }
    // The fork is durable; a display projection cannot authorize compensation.
    try {
      await targetDoc.syncModelSummary();
    } catch {
      this.deps.logger.warn(`[${targetSessionId}] Failed to publish fork model summary`);
    }
  }
}
