import { parseSessionLink } from '@lody/shared/session-link';
import { selectTranscriptHistoryPositions } from '@lody/shared/session-data';
import {
  DEFAULT_GITLAB_BASE_URL,
  GIT_HOST_CONTROL_MR_PROTOCOL_VERSION,
  MachineGitHostControlResultSchema,
  MachineGitHostRequestSecretEnvelopeSchema,
  MachineGitHostResultSecretEnvelopeSchema,
  isDefaultGitHubRemoteRepo,
  isManagedRemoteProject,
  machineSupportsGitHostControl,
  normalizeRemoteRepoRef,
  readSessionBotId,
  type BotId,
  type GitLabRepoRef,
  type RemoteRepoRef,
} from '@lody/shared';
import { GitHostService, getDefaultGitHostService } from '@/lib/git-hosts';
import type {
  SessionBackend,
  SessionHistoryReadPort,
  SessionTranscriptSource,
} from '@/session/session-backend';
import {
  readProjectDefaultMcpIds,
  syncMcpCatalog,
  waitForMcpDefaultCatalog,
} from '@/lib/workspace-mcp-store';
import {
  getDaemonWorkspace,
  readEncryptedMachineAccess,
  resolveDaemonTarget,
  type DaemonTargetResolution,
} from '@/lib/session-command-environment';
import { FlockSyncUnavailableError } from '@/lib/loro/flock-sync-errors';
import type { SessionSteerResponse } from '@lody/shared';
import {
  computeActivityWatermarkPatch,
  normalizeMcpServerIdSelection,
  resolveSessionConversationConfig,
} from '@lody/shared';
import {
  SessionLiveStatusResponseSchema,
  type SessionLiveActivity,
  type SessionLiveStatusResponse,
} from '@lody/shared/local-machine-rpc';
import {
  getMachineRoomId,
  machineSupportsE2eeRoostStreams,
  machineSupportsProtocolCapability,
  MACHINE_PROTOCOL_CAPABILITIES,
  OPERATION_INBOX_PROTOCOL_VERSION,
} from '@lody/shared';
import {
  assertMachineFlockCacheSufficient,
  getSyncRetryability,
  SessionRunConfigValidationError,
  validateWithMachineFlockFreshness,
  type MachineFlockFreshness,
} from './session-catalog-read';
export {
  MachineFlockReadUnavailableError,
  SessionRunConfigValidationError,
} from './session-catalog-read';
import { sessionInboxCommand } from './session-inbox';
import { completionItems, summarizeCompletionCounts } from '@/orchestration/inbox/model';
import {
  formatDidYouMeanSuffix,
  resolveMcpAgentConfigSelection,
  resolveMcpLocalProjectSelection,
  resolveMcpMachineSelection,
} from '@/mcp/entity-selector';
import {
  MachineOfflineError,
  classifyMachinePresence,
  readMachinePresence,
  type MachinePresence,
} from './session-machine-presence';
export { MachineOfflineError } from './session-machine-presence';
import { normalizeSessionTurnInputConfig } from '@lody/shared';
import { prepareSessionInputAttachments } from '@/lib/session-input-attachments';
import { buildCommandInputBlocks, type SessionInputAttachment } from '@/lib/session-input-content';
import { createCommandAttachmentTransfer } from '@/lib/cloud-cli-port';
import { inputBlocksToHistoryItems, type SessionInputBlock } from '@lody/shared';
import type { MessageAuthor, AgentMessageAuthor } from '@lody/shared';
import {
  ACP_CAPABILITY_ROW_FAMILIES,
  getDeclaredModelControls,
  getAcpModelEffortChoices,
  getAcpModelFastSupport,
  getAcpModelSpeedTiers,
  isAcpPermissionConfigOption,
  withAcpConfigOptionsForModel,
  machineSupportsPreparedSessionInputProtocol,
  machineSupportsMemoryProviders,
  resolveNewSessionHistoryBackend,
} from '@lody/shared';
import {
  materializePreparedSessionInput,
  commitPreparedSessionDispatch,
  isPreparedSessionDispatched,
  type PreparedSessionInput,
} from '@/lib/prepared-session-input';
import { Command, Option } from 'commander';
import {
  SessionDiscoveryFilterShape,
  matchesSessionDiscovery,
  type SessionDiscoveryFilters,
} from '@/lib/discovery-query';
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { v4 as uuidV4 } from 'uuid';
import {
  extractLocalProjectLocalBranchNames,
  localProjectsLegacy,
  selectLocalProjectBranchSelector,
} from '@lody/shared/node/local-project';
import {
  type ACPSessionConfig,
  type MessageContent,
  MachineStatusResponseSchema,
  SessionCancelResponseSchema,
  SessionStatusFactory,
  canPermanentlyDeleteSession,
  isWorkspaceAdminRole,
  readSessionOperationTargets,
  type BillingQuotaAdmission,
  evaluateSessionCreateQuota,
  evaluateSessionTurnQuota,
  formatSessionQuotaRejection,
  isBillingQuotaExempt,
  getAcpCapabilityCacheKey,
  getBuiltinDefaultModeId,
  getMachineFlockAcpCapabilities,
  getReadableAcpCapabilityCacheEntry,
  getReadableAcpCapabilityCacheEntryForRuntimeOverrides,
  getMachineFlockDocId,
  planStatusViewCommand,
  readMachineFlockRowsFromFlock,
  resolveActiveAssistantTurnId,
  resolveLogicalParentRowId,
  statusViewSessionsFromMetas,
  getServerNow,
  getSessionRoomId,
  getSessionIdFromRoomId,
  isLoroRepoDocDeleted,
  isMachineDocRoomId,
  isSessionDocRoomId,
  hasAgentRunConfigSelection,
  ACP_CONFIG_OPTION_OFF_VALUE,
  ACP_CONFIG_OPTION_ON_VALUE,
  ACP_FAST_MODE_VALUE_FAST,
  ACP_FAST_MODE_VALUE_ULTRAFAST,
  isAcpFastModeConfigId,
  isAcpNormalSpeedAlias,
  isAcpThoughtLevelConfigOption,
  formatBranchAlreadyExistsError,
  formatBranchNotFoundError,
  githubBranchExists,
  hasGitBranchRefConflict,
  isValidGitBranchName,
  reconcileAgentRoleRunConfig,
  resolveAgentRunConfigSelection,
  resolveBaseBranchPreference,
  resolveProjectGitHubRepo,
  type AgentRunConfigSelection,
  type AcpCapabilityCacheEntry,
  type AcpConfigOptionSummary,
  type AgentConfigMeta,
  type BuiltinRuntimeOverrides,
  type AgentRoleId,
  type LocalProjectGitState,
  type LocalProjectId,
  type LocalProjectMeta,
  type MachineId,
  type MachineMeta,
  type ProjectRef,
  type SessionHistory,
  type SessionHistoryInput,
  SessionDispatchTurnResponseSchema,
  type SessionHistoryBackendKind,
  type SessionQuotaKind,
  type SessionTurnInputConfig,
  type SessionId,
  type SessionMeta,
  type SessionOperation,
  type WorkspaceId,
  deriveDraftSessionTitle,
  NEW_SESSION_HISTORY_BACKEND,
} from '@lody/shared';
import { readSessionHistoryMetadata, type SessionTurn } from '@lody/shared/session-data';
import { AuthClient } from '@/lib/auth';
import { setCliAnalyticsUserId } from '@/lib/analytics/posthog';
import { createCliDailyActiveTracker } from './analytics-events';
import {
  dispatchLocalControl,
  localMachineRpc,
  withWorkspaceManager as withCommandWorkspaceManager,
  withMachineRpcClient,
  ensureWorkspaceMetaSynced,
  listAliveDocMetas,
  listAliveSessionMetas,
  listAliveRoomIds,
  LocalDaemonAvailabilityError,
  normalizeCliValue,
  listWorkspaceCandidates,
  printJson,
  resolveStructuredOutputMode as resolveOutputMode,
  resolveWorkspaceOrThrow,
  resolveWorkspaceSelectorEnv,
  selectWorkspaceSummary,
  syncDocForRead,
  syncCommandTime,
  syncWorkspaceMetaForRead,
  type AuthContext,
  type CommonCommandOptions,
} from '@/lib/command-runtime';
import {
  LoroDocumentManager,
  type MachinePresenceView,
  type SessionDocument,
} from '@/lib/loro/doc';
import {
  archiveLocalSessionViaRustIpc,
  assertSupportedLocalIpcOptions,
  cancelLocalSessionViaRustIpc,
  chatLocalSessionViaRustIpc,
  createLocalSessionViaRustIpc,
  historyLocalSessionViaRustIpc,
  listLocalSessionsViaRustIpc,
  resolveRustLocalControlTarget,
  statusLocalSessionViaRustIpc,
} from '@/lib/rust-local-session-ipc';
import { renderTerminalTable } from '@/lib/terminal-table';
import {
  canDelegateMachineUseForCliToken,
  canRequestMachineForCliToken,
  canUseMachineForCliToken,
  ensureCloudMachineAwakeForCliToken,
  type EnsureCloudMachineAwakeForCliResult,
  type WorkspaceBillingEntitlement,
  type WorkspaceGitHubRepository,
  listWorkspaceGitHubRepositoriesForCliToken,
  listWorkspacesForToken,
  type MachineAccessCheckResult,
  type WorkspaceSummary,
} from '@/lib/workspace';
import { getWorkspaceGitHubAccessTokenForCliToken } from '@/lib/github-token-manager';
import { LODY_AUTH_URL } from '@/utils/const';
import { readMachineLocalProjects } from '@/lib/local-project-meta';
import { getSessionCommandEnvironment } from '@/lib/session-command-environment';
import { listMergedAgentConfigs } from '@/lib/agent-config-machine-flock';
import { openMachineAgentRows } from '@/lib/machine-agent-rows';
import {
  applyAgentRoleCreateTarget,
  composeAgentRolePrompt,
  resolveAgentRoleCreateFromCatalog,
} from '@/lib/agent-role-create';
import { getLogger, rootLogger, routeLoggerToStderr } from '@/utils/logger';
import { parseEnvAssignments } from './agent-config';
import { formatErrorMessage } from '@/utils/format-error';
import {
  SessionTurnWaitError,
  sessionHistoryActivityAt,
  type SessionTurnOutputEvent,
  type StructuredSessionOutputMode,
  waitForTurnCompletion,
} from './session-output';
import { flushTelemetry } from '@/instrument';
import { captureSessionCommandEvent } from './analytics-events';
import { readMachineAccessWithBoundedRetry } from '@/session/session-access-retry';
import {
  createSessionBackend,
  openSessionReadPort,
  readHistoryEntry,
} from '@/session/session-backend';
import { Effect } from 'effect';
import { createSessionObserveWriter, resolveObserveSelection } from './session-observe';
import { acquireSessionObservation } from './session-observe-runtime';
import { WorkspaceSessionObserver } from './session-observe-workspace';

type CommonOptions = CommonCommandOptions;

export type DelegatedSessionRequester = {
  userId: string;
  author?: AgentMessageAuthor;
};

/** Delegation without provenance must never be recorded as human input. */
/**
 * Classify encrypted delegation before writing. Same-machine inputs retain the
 * signed human root and verified principal. Cross-machine Owner work keeps the
 * machine-signed path; unverifiable origins refuse.
 */
async function classifyDelegatedEncryptedInput(
  manager: LoroDocumentManager,
  delegatedRequester: DelegatedSessionRequester | undefined,
  targetMachineId: string,
  userTurnId: string
): Promise<
  | { principal: 'owner' | 'member'; derivedFrom?: { sessionId: string; userTurnId: string } }
  | undefined
> {
  if (!delegatedRequester || !manager.isEncryptedWorkspace()) return undefined;
  const author = delegatedRequester.author;
  const daemon = getDaemonWorkspace();
  if (!author || !daemon?.classifyEncryptedDerivation || daemon.manager !== manager)
    throw new Error('e2ee_derivation_unavailable');
  const origin = { sessionId: author.sessionId, userTurnId: author.turnId };
  const resolved = await daemon.classifyEncryptedDerivation(origin, {
    machineId: targetMachineId,
    userTurnId,
  });
  return resolved === 'owner'
    ? { principal: 'owner' }
    : { principal: resolved.principal, derivedFrom: resolved.origin };
}

const resolveSessionInputAuthor = (
  userId: string,
  delegatedRequester?: DelegatedSessionRequester
): MessageAuthor => {
  if (!delegatedRequester) return { v: 1, kind: 'human', userId };
  if (!delegatedRequester.author) {
    throw new Error('Delegated message is missing Agent source identity.');
  }
  return delegatedRequester.author;
};

type ResolvedSessionRequester = {
  userId: string;
  isDelegated: boolean;
};

export const DEFAULT_SESSION_LIST_LIMIT = 50;
export const MAX_MCP_SESSION_LIST_LIMIT = 200;
export const DEFAULT_SESSION_HISTORY_LIMIT = 50;
export const MAX_MCP_SESSION_HISTORY_LIMIT = 200;

const parseSessionHistoryBackend = (value: string): SessionHistoryBackendKind => {
  if (value !== 'loro' && value !== 'roost') {
    throw new Error(`Unsupported session history backend: ${value}`);
  }
  return value;
};

type PromptOptions = {
  attach?: string[];
  prompt?: string;
  promptFile?: string;
};

export type SessionCreatePlacement =
  | { readonly kind: 'standalone' }
  | { readonly kind: 'subconversation'; readonly parentConversationId?: SessionId };

export type CreateOptions = CommonOptions &
  PromptOptions & {
    inputAttachments?: SessionInputAttachment[];
    title?: string;
    machine?: string;
    agent?: string;
    agentConfig?: string;
    /** CLI `--agent-role` selector (id or name), resolved from the workspace catalog. */
    agentRole?: string;
    currentSessionId?: SessionId;
    defaultMachineId?: MachineId;
    requesterUserId?: string;
    /** Trusted human requester supplied by a delegated internal caller. */
    delegatedRequester?: DelegatedSessionRequester;
    sessionOwnerUserId?: string;
    parent?: string;
    useCurrentSessionAsParent?: boolean;
    /** CLI `--standalone`: `conversationPlacement` of kind `standalone`. */
    standalone?: boolean;
    /** Mutually exclusive logical placement: standalone fire-and-forget vs sub-conversation. */
    conversationPlacement?: SessionCreatePlacement;
    repo?: string;
    gitlabRepo?: string;
    gitlabBaseUrl?: string;
    localProject?: string;
    worktree?: boolean;
    branch?: string;
    newBranch?: string;
    mode?: string;
    model?: string;
    configOption?: string[];
    mcpServerIds?: string;
    env?: string[];
    wait?: boolean;
    timeout?: number;
    /** Explicit history backend selection for this session. */
    historyBackend?: SessionHistoryBackendKind;
    /** Stable ids preallocated by durable orchestration recovery. */
    sessionId?: SessionId;
    userTurnId?: string;
    /** Lody-originated execution-chain depth for the initial input. */
    chainDepth?: number;
    /** Agent Role provenance frozen when the create Operation is accepted. */
    agentRoleId?: string;
    agentRoleRevision?: number;
    agentRoleSnapshot?: import('@lody/shared').AgentRoleSnapshot;
    /**
     * Role instruction frozen at acceptance. It is prepended to the execution
     * prompt only; the visible user turn keeps the authored prompt.
     */
    agentRolePromptPrefix?: string;
    /** Durable batch Operations intentionally bypass cooperative session quotas. */
    bypassSessionQuota?: boolean;
    /**
     * Trusted internal marker for a create whose caller already completed the
     * request-level workspace Meta read before accepting durable target ids.
     * Materialization/replay must not add a second remote read barrier.
     */
    workspaceMetaPrewriteSatisfied?: boolean;
    cloudMachineWakeSatisfied?: boolean;
  };

export type ChatOptions = CommonOptions &
  PromptOptions & {
    mode?: string;
    model?: string;
    configOption?: string[];
    mcpServerIds?: string;
    deliveryMode?: string;
    steer?: boolean;
    wait?: boolean;
    timeout?: number;
  };

/** Additive Stop fields are sent only to a peer that implements Inbox pause/resume. */
export function getSessionCancelProtocolFields(
  machine: Parameters<typeof machineSupportsProtocolCapability>[0],
  cancelId: string,
  pauseInbox: boolean
): { cancelId?: string; pauseInbox?: boolean } {
  return machineSupportsProtocolCapability(
    machine,
    MACHINE_PROTOCOL_CAPABILITIES.operationInbox,
    OPERATION_INBOX_PROTOCOL_VERSION
  )
    ? { cancelId, pauseInbox }
    : {};
}

export async function ensureSessionCreateWorkspaceMetaFresh(args: {
  manager: Pick<LoroDocumentManager, 'syncMetaOrThrow'>;
  workspaceId: WorkspaceId;
  prewriteSatisfied: boolean;
}): Promise<void> {
  if (args.prewriteSatisfied) return;
  await syncWorkspaceMetaForRead(args.manager, `session.create:${args.workspaceId}:prewrite`);
}

type ListOptions = CommonOptions &
  SessionDiscoveryFilters & {
    archived?: boolean;
    all?: boolean;
    limit?: number;
    openedBy?: string;
    openedByCurrent?: boolean;
  };

type RenameOptions = CommonOptions & {
  title?: string;
};

type HistoryOptions = CommonOptions & {
  all?: boolean;
  limit?: number;
  reverse?: boolean;
};

type ResolveWorkspaceForSessionOptions =
  | string
  | {
      workspace?: string;
      offline?: boolean;
      reason: string;
    };

type SessionShowResult = {
  workspace: WorkspaceSummary;
  session: SessionMeta;
  historyCount: number;
  latestHistoryAt?: string;
  messageQueueCount: number;
};

type SessionStatusResult = {
  workspace: WorkspaceSummary;
  sessionId: SessionId;
  status: SessionMeta['status'];
  liveStatus: {
    state: 'idle' | 'initializing' | 'running' | 'waiting' | 'unavailable' | 'unknown';
    source: 'machine' | 'none';
    reason?: string;
  };
  machineId: MachineId;
  machineOnline: boolean;
  agent: {
    cliType: SessionMeta['cliType'];
    agentType: SessionMeta['agentType'];
    agentConfigId?: SessionMeta['agentConfigId'];
  };
  archived: boolean;
  activeTurn?: {
    assistantTurnId: string;
    processingUserMsgId?: string;
    latestUserMsgId?: string;
  };
  openedBySessionId?: SessionId;
  openedByRootSessionId?: SessionId;
  parentConversationId?: SessionId | null;
  parentSessionId?: SessionId;
  latestUserMsgId?: string;
  processingUserMsgId?: string;
  lastHandledUserMsgId?: string;
};

type SessionTranscriptRole = Extract<SessionHistoryInput['role'], 'user' | 'assistant' | 'system'>;

export type SessionTranscriptEntry = {
  index: number;
  id: string;
  role: SessionTranscriptRole;
  author?: MessageAuthor;
  timestamp: string;
  completedAt?: string;
  text: string;
};

type PromptStdinState = {
  wasRead: boolean;
  text?: string;
};

type SessionCreateRollbackManager = {
  repo: {
    deleteDoc(roomId: string): Promise<void>;
  };
  cleanSessionDoc(sessionId: SessionId, options?: { preserveStatus?: boolean }): Promise<void>;
};

type LocalProjectSelectorCandidate = {
  id: string;
  name?: string | null;
  rootPath?: string | null;
};

type ResolvedCreateContext = {
  targetMachine: MachineMeta;
  agentConfig: AgentConfigMeta;
  project?: ProjectRef;
  parentSessionId?: SessionId;
  openedBySessionId?: SessionId;
  openedByRootSessionId?: SessionId;
  openedByBotId?: BotId;
};

type SessionActivityTimestampManager = {
  repo: {
    getDocMeta(roomId: string): Promise<{ meta?: unknown; deleted?: boolean } | undefined>;
    upsertDocMeta(roomId: string, meta: Partial<SessionMeta>): Promise<unknown>;
  };
};

export function resolvePromptCandidate(input: {
  prompt?: string;
  promptFileContent?: string;
  positionalPrompt?: string;
  stdinText?: string;
}): string | undefined {
  return (
    normalizeCliValue(input.prompt) ??
    normalizeCliValue(input.promptFileContent) ??
    normalizeCliValue(input.positionalPrompt) ??
    normalizeCliValue(input.stdinText)
  );
}

export function sortSessionMetas(sessions: SessionMeta[]): SessionMeta[] {
  return [...sessions].sort((left, right) => {
    const leftCreatedAt = Date.parse(left.createdAt);
    const rightCreatedAt = Date.parse(right.createdAt);
    const leftTime = left.lastMessageAt ?? (Number.isFinite(leftCreatedAt) ? leftCreatedAt : 0);
    const rightTime = right.lastMessageAt ?? (Number.isFinite(rightCreatedAt) ? rightCreatedAt : 0);
    if (leftTime !== rightTime) {
      return rightTime - leftTime;
    }
    return right.id.localeCompare(left.id);
  });
}

export function filterSessionMetas(
  sessions: SessionMeta[],
  options: {
    archivedOnly?: boolean;
    includeAll?: boolean;
    openedBySessionId?: SessionId;
  } & SessionDiscoveryFilters
): SessionMeta[] {
  let result: SessionMeta[];
  if (options.includeAll) {
    result = [...sessions];
  } else if (options.archivedOnly) {
    result = sessions.filter((session) => session.isArchived === true);
  } else {
    result = sessions.filter((session) => session.isArchived !== true);
  }
  if (options.openedBySessionId) {
    result = result.filter((session) => session.openedBySessionId === options.openedBySessionId);
  }
  return result.filter((session) => matchesSessionDiscovery(session, options));
}

function formatAgentConfigCandidates(configs: AgentConfigMeta[]): string {
  return configs
    .map((config) => `${config.name} (${config.id})`)
    .sort((left, right) => left.localeCompare(right))
    .join(', ');
}

function selectUniqueAgentConfigByIdOrName(
  configs: AgentConfigMeta[],
  selector: string
): AgentConfigMeta {
  const normalizedSelector = normalizeCliValue(selector);
  if (!normalizedSelector) {
    throw new Error('Missing agent config selector.');
  }

  try {
    const resolved = resolveMcpAgentConfigSelection(normalizedSelector, configs);
    if (resolved) {
      return resolved;
    }
  } catch {
    throw new Error(
      `Agent config selector is ambiguous: ${normalizedSelector}. Use an id instead. Candidates: ${formatAgentConfigCandidates(configs)}`
    );
  }

  const hints = formatDidYouMeanSuffix(
    normalizedSelector,
    configs.map((config) => ({ id: config.id, name: config.name }))
  );
  throw new Error(
    `Agent config not found: ${normalizedSelector}. Candidates: ${formatAgentConfigCandidates(configs)}${hints}`
  );
}

export function resolveCreateAgentSelector(options: {
  agent?: string;
  agentConfig?: string;
}): string | undefined {
  const agent = normalizeCliValue(options.agent);
  const agentConfig = normalizeCliValue(options.agentConfig);
  if (agent && agentConfig && agent !== agentConfig) {
    throw new Error('Pass either --agent or --agent-config, not both.');
  }
  return agentConfig ?? agent;
}

function buildAgentPrompt(prompt: string, agentPrompt = ''): string {
  return [agentPrompt, prompt].filter((part) => part?.trim()).join('\n\n');
}

function parsePositiveIntOption(value: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid numeric value: ${value}`);
  }
  return parsed;
}

const resolveStructuredOutputMode = resolveOutputMode;

export function resolveChatDeliveryMode(options: {
  deliveryMode?: string;
  steer?: boolean;
  wait?: boolean;
}): SessionChatDeliveryMode {
  const normalizedDeliveryMode = normalizeCliValue(options.deliveryMode);
  if (
    options.deliveryMode !== undefined &&
    normalizedDeliveryMode !== 'queue' &&
    normalizedDeliveryMode !== 'steer' &&
    normalizedDeliveryMode !== 'interrupt'
  ) {
    throw new Error(
      `Invalid --delivery-mode value: ${normalizedDeliveryMode ?? JSON.stringify(options.deliveryMode)}. Expected "queue", "steer" or "interrupt".`
    );
  }
  if (options.steer && normalizedDeliveryMode && normalizedDeliveryMode !== 'steer') {
    throw new Error(`Cannot combine --steer with --delivery-mode ${normalizedDeliveryMode}.`);
  }
  const deliveryMode: SessionChatDeliveryMode =
    normalizedDeliveryMode === 'interrupt'
      ? 'interrupt'
      : options.steer || normalizedDeliveryMode === 'steer'
        ? 'steer'
        : 'queue';
  if (deliveryMode === 'steer' && options.wait) {
    throw new Error(
      'Cannot combine --wait with steer delivery (--steer or --delivery-mode steer). ' +
        'Steered messages inject into the active turn instead of creating a new assistant turn to wait on.'
    );
  }
  return deliveryMode;
}

export function shouldWaitForSessionCompletion(options: {
  wait?: boolean;
  json?: boolean;
  jsonl?: boolean;
}): boolean {
  return options.wait === true;
}

function isTranscriptRole(role: SessionTurn['role']): role is SessionTranscriptRole {
  return role === 'user' || role === 'assistant' || role === 'system';
}

function formatTranscriptImage(item: Extract<MessageContent, { type: 'image' }>): string {
  const fileName = normalizeCliValue(item.fileName);
  return fileName ? `[image: ${fileName}]` : '[image]';
}

function formatOperationCompletionSummary(
  item: Extract<MessageContent, { type: 'operation_completion' }>
): string {
  const { completion } = item;
  if (completion.type === 'error') {
    const msg = completion.error.message.replace(/\s+/g, ' ').trim().slice(0, 200);
    return `[operation_completion ${item.operationId} (${item.operationKind}): error ${completion.error.code}${msg ? ` - ${msg}` : ''}]`;
  }
  const items = completionItems(completion);
  const targets: string[] = [];
  for (const entry of items) {
    if (targets.length < 5 && entry.target?.sessionId) {
      targets.push(
        entry.label ? `${entry.label}(${entry.target.sessionId})` : entry.target.sessionId
      );
    }
  }
  const counts = summarizeCompletionCounts(items);
  const targetSuffix = targets.length
    ? `; targets: ${targets.join(', ')}${items.length > targets.length ? `, +${items.length - targets.length} more` : ''}`
    : '';
  return `[operation_completion ${item.operationId} (${item.operationKind}): ${completion.type}${counts ? ` (${counts})` : ''}${targetSuffix}]`;
}

function formatVisibleTranscriptItem(
  item: MessageContent,
  options?: { summarizeOperationCompletions?: boolean }
): string | undefined {
  if (item.type === 'text') {
    return normalizeCliValue(item.text);
  }

  if (item.type === 'image') {
    return formatTranscriptImage(item);
  }

  if (item.type === 'image_group') {
    const parts = item.images.map((image) => formatTranscriptImage({ type: 'image', ...image }));
    return parts.join('\n\n').trim() || undefined;
  }

  if (item.type === 'operation_completion') {
    if (options?.summarizeOperationCompletions) {
      return formatOperationCompletionSummary(item);
    }
    return JSON.stringify({
      type: item.type,
      deliveryId: item.deliveryId,
      operationId: item.operationId,
      operationKind: item.operationKind,
      ...(item.progressMessageId ? { progressMessageId: item.progressMessageId } : {}),
      completion: item.completion,
    });
  }

  return undefined;
}

function extractTranscriptText(
  items: MessageContent[] | undefined,
  role: SessionTranscriptRole,
  options?: { summarizeOperationCompletions?: boolean }
): string | undefined {
  if (role === 'assistant') {
    let lastVisible: string | undefined;
    for (const item of items ?? []) {
      const visible = formatVisibleTranscriptItem(item, options);
      if (visible) {
        lastVisible = visible;
      }
    }
    return lastVisible;
  }

  const parts: string[] = [];
  for (const item of items ?? []) {
    const visible = formatVisibleTranscriptItem(item, options);
    if (visible) {
      parts.push(visible);
    }
  }

  const text = parts.join('\n\n').trim();
  return text || undefined;
}

/**
 * Whether a raw history row is part of the displayable transcript. Shared by the
 * whole-history formatter and by bounded paging, so both agree on `limit`
 * counting displayable entries while positions stay raw.
 */
export function isVisibleTranscriptTurn(
  entry: SessionTurn
): entry is SessionTurn & { role: SessionTranscriptRole } {
  if (!isTranscriptRole(entry.role)) return false;
  if (
    entry.role === 'system' &&
    !(entry.items as Array<{ type?: string }> | undefined)?.some(
      (item) => item.type === 'operation_completion'
    )
  ) {
    return false;
  }
  return (
    extractTranscriptText(entry.items as MessageContent[] | undefined, entry.role) !== undefined
  );
}

/** Format one raw row at its raw position, or `undefined` when not displayable. */
export function toSessionTranscriptEntry(
  index: number,
  entry: SessionTurn,
  options?: { summarizeOperationCompletions?: boolean }
): SessionTranscriptEntry | undefined {
  if (!isVisibleTranscriptTurn(entry)) return undefined;
  const text = extractTranscriptText(
    entry.items as MessageContent[] | undefined,
    entry.role,
    options
  );
  if (!text) return undefined;
  const completedAt =
    typeof entry.endedAt === 'number' && Number.isFinite(entry.endedAt)
      ? new Date(entry.endedAt).toISOString()
      : undefined;
  return {
    index,
    id: entry.id,
    role: entry.role,
    ...(entry.author ? { author: entry.author } : {}),
    timestamp: entry.timestamp,
    ...(completedAt ? { completedAt } : {}),
    text,
  };
}

export function toSessionTranscriptEntries(
  history: readonly SessionTurn[]
): SessionTranscriptEntry[] {
  const entries: SessionTranscriptEntry[] = [];
  for (const [index, entry] of history.entries()) {
    const formatted = toSessionTranscriptEntry(index, entry);
    if (formatted) entries.push(formatted);
  }

  return entries;
}

export function selectSessionTranscriptEntries(
  entries: SessionTranscriptEntry[],
  options: { all?: boolean; limit?: number; reverse?: boolean }
): SessionTranscriptEntry[] {
  const selected = options.all
    ? [...entries]
    : entries.slice(-(options.limit ?? DEFAULT_SESSION_HISTORY_LIMIT));
  if (options.reverse) {
    selected.reverse();
  }
  return selected;
}

/**
 * The visible transcript: the last `limit` visible turns (or all of them), with
 * `hasMore` and, where the reader counts them, `total`. A local replica selects
 * over its whole history and always reports `total`; a native engine reader
 * reads back from the tail only and reports `hasMore` alone.
 */
export async function readSessionTranscript(
  backend: Pick<SessionHistoryReadPort, 'readHistory'> & SessionTranscriptSource,
  options: { all?: boolean; limit?: number; reverse?: boolean }
): Promise<{ total?: number; hasMore: boolean; entries: SessionTranscriptEntry[] }> {
  if (options.all) {
    const transcript = toSessionTranscriptEntries(await backend.readHistory());
    return {
      total: transcript.length,
      hasMore: false,
      entries: selectSessionTranscriptEntries(transcript, options),
    };
  }
  let hasMore = false,
    total: number | undefined,
    positions: number[] = [];
  let selected: SessionHistoryInput[];
  if (backend.readHistoryTranscript) {
    const result = await backend.readHistoryTranscript(options);
    total = result.total;
    hasMore = result.hasMore;
    positions = result.positions;
    selected = result.entries;
  } else if ('readHistorySelection' in backend) {
    selected = await backend.readHistorySelection(
      (rows) => {
        const result = selectTranscriptHistoryPositions(rows, options);
        total = result.total;
        hasMore = result.total > result.positions.length;
        positions = result.positions;
        return positions;
      },
      { transcriptVisibility: true }
    );
  } else throw new Error('session_transcript_unavailable');
  return {
    ...(total === undefined ? {} : { total }),
    hasMore,
    entries: selected.flatMap((entry, index) => {
      const formatted = toSessionTranscriptEntry(positions[index]!, entry);
      return formatted ? [formatted] : [];
    }),
  };
}

export function renderSessionTranscript(entries: SessionTranscriptEntry[]): string {
  if (entries.length === 0) {
    return 'No visible history found.';
  }

  return entries
    .map((entry) => `[${entry.role}] ${entry.timestamp} ${entry.id}\n${entry.text}`)
    .join('\n\n');
}

export function renderAssistantTurnCompletion(content: MessageContent[]): string {
  return extractTranscriptText(content, 'assistant') ?? 'No visible assistant reply found.';
}

async function readStdinText(): Promise<string> {
  const chunks: string[] = [];
  return await new Promise<string>((resolve, reject) => {
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    });
    process.stdin.on('end', () => resolve(chunks.join('')));
    process.stdin.on('error', reject);
  });
}

async function readPromptStdinState(): Promise<PromptStdinState> {
  if (process.stdin.isTTY) {
    return { wasRead: false };
  }

  return {
    wasRead: true,
    text: resolvePromptCandidate({ stdinText: await readStdinText() }),
  };
}

export function hasNonPositionalPromptSource(input: {
  prompt?: string;
  promptFile?: string;
  stdinText?: string;
}): boolean {
  return (
    normalizeCliValue(input.prompt) !== undefined ||
    normalizeCliValue(input.promptFile) !== undefined ||
    normalizeCliValue(input.stdinText) !== undefined
  );
}

export function shouldReadStdinForChatArgResolution(input: {
  sessionIdArg?: string;
  promptArg?: string;
  envSessionId?: string;
  prompt?: string;
  promptFile?: string;
  stdinIsTty: boolean;
}): boolean {
  if (input.stdinIsTty) {
    return false;
  }

  if (hasNonPositionalPromptSource({ prompt: input.prompt, promptFile: input.promptFile })) {
    return false;
  }

  return (
    normalizeCliValue(input.sessionIdArg) !== undefined &&
    normalizeCliValue(input.promptArg) === undefined &&
    normalizeCliValue(input.envSessionId) !== undefined
  );
}

async function readPromptText(
  options: PromptOptions,
  positionalPrompt?: string,
  stdinState: PromptStdinState = { wasRead: false }
): Promise<string> {
  const explicitPrompt = normalizeCliValue(options.prompt);
  if (explicitPrompt) {
    return explicitPrompt;
  }

  const promptFile = normalizeCliValue(options.promptFile);
  if (promptFile) {
    const fileContent =
      promptFile === '-'
        ? stdinState.wasRead
          ? (stdinState.text ?? '')
          : await readStdinText()
        : await fs.readFile(promptFile, 'utf8');
    const resolved = resolvePromptCandidate({ promptFileContent: fileContent });
    if (!resolved) {
      throw new Error(`Prompt input is empty: ${promptFile}`);
    }
    return resolved;
  }

  const positional = normalizeCliValue(positionalPrompt);
  if (positional) {
    return positional;
  }

  if (stdinState.wasRead) {
    if (stdinState.text) {
      return stdinState.text;
    }
  } else if (!process.stdin.isTTY) {
    const resolved = resolvePromptCandidate({ stdinText: await readStdinText() });
    if (resolved) {
      return resolved;
    }
  }

  if (options.attach?.length) return '';

  throw new Error(
    'Missing prompt. Pass a positional prompt, --prompt, --prompt-file, or pipe stdin.'
  );
}

function collectListOption(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

export function resolveRenameArgs(input: {
  sessionIdArg?: string;
  titleArg?: string;
  optionTitle?: string;
  envSessionId?: string;
}): { sessionId: SessionId; title: string } {
  const sessionIdArg = normalizeCliValue(input.sessionIdArg);
  const titleArg = normalizeCliValue(input.titleArg);
  const optionTitle = normalizeCliValue(input.optionTitle);
  const envSessionId = normalizeCliValue(input.envSessionId);

  if (optionTitle) {
    const sessionId = sessionIdArg ?? envSessionId;
    if (!sessionId) {
      throw new Error('Missing session ID. Pass one explicitly or set LODY_SESSION_ID.');
    }
    return {
      sessionId: sessionId as SessionId,
      title: optionTitle,
    };
  }

  if (titleArg) {
    const sessionId = sessionIdArg ?? envSessionId;
    if (!sessionId) {
      throw new Error('Missing session ID. Pass one explicitly or set LODY_SESSION_ID.');
    }
    return {
      sessionId: sessionId as SessionId,
      title: titleArg,
    };
  }

  if (sessionIdArg && envSessionId) {
    throw new Error(
      'Missing title. When LODY_SESSION_ID is set, pass --title to rename that session or provide both <sessionId> <title>.'
    );
  }

  if (!sessionIdArg && envSessionId) {
    throw new Error('Missing title. Pass it positionally or with --title.');
  }

  if (sessionIdArg) {
    throw new Error('Missing title. Pass it positionally or with --title.');
  }

  throw new Error('Missing session ID. Pass one explicitly or set LODY_SESSION_ID.');
}

export function resolveChatArgs(input: {
  sessionIdArg?: string;
  promptArg?: string;
  envSessionId?: string;
  hasNonPositionalPromptSource?: boolean;
}): { sessionId: SessionId; positionalPrompt?: string } {
  const sessionIdArg = normalizeCliValue(input.sessionIdArg);
  const promptArg = normalizeCliValue(input.promptArg);
  const envSessionId = normalizeCliValue(input.envSessionId);

  if (promptArg) {
    const sessionId = sessionIdArg ?? envSessionId;
    if (!sessionId) {
      throw new Error('Missing session ID. Pass one explicitly or set LODY_SESSION_ID.');
    }
    return {
      sessionId: sessionId as SessionId,
      positionalPrompt: promptArg,
    };
  }

  if (sessionIdArg && envSessionId && !input.hasNonPositionalPromptSource) {
    return {
      sessionId: envSessionId as SessionId,
      positionalPrompt: sessionIdArg,
    };
  }

  const sessionId = sessionIdArg ?? envSessionId;
  if (!sessionId) {
    throw new Error('Missing session ID. Pass one explicitly or set LODY_SESSION_ID.');
  }

  return {
    sessionId: sessionId as SessionId,
  };
}

export async function rollbackPendingSessionCreate(
  manager: SessionCreateRollbackManager,
  sessionId: SessionId,
  logger: Pick<ReturnType<typeof getLogger>, 'warn'> = getLogger('session')
): Promise<void> {
  const sessionRoomId = getSessionRoomId(sessionId);

  try {
    await manager.repo.deleteDoc(sessionRoomId);
  } catch (error) {
    logger.warn(
      `Failed to delete session metadata during rollback for ${sessionId}: ${formatErrorMessage(
        error
      )}`
    );
  }

  try {
    await manager.cleanSessionDoc(sessionId, { preserveStatus: true });
  } catch (error) {
    logger.warn(
      `Failed to clean session document during rollback for ${sessionId}: ${formatErrorMessage(
        error
      )}`
    );
  }
}

const sessionCommandDailyActive = createCliDailyActiveTracker();

function getAuthContextOrThrow(): AuthContext {
  const authClient = new AuthClient(getLogger('session'));
  const authInfo = authClient.getAuthInfo();
  if (!authInfo) {
    throw new Error('Not logged in. Run `lody login` first.');
  }
  setCliAnalyticsUserId(authInfo.user.id);
  sessionCommandDailyActive.recordIfNewDay();

  return {
    token: authInfo.token,
    userId: authInfo.user.id,
    userName: normalizeCliValue(authInfo.user.name ?? undefined) ?? authInfo.user.email,
    userEmail: authInfo.user.email,
    machineId: authInfo.machine.machineId as MachineId,
    machineName: authInfo.machine.machineName,
  };
}

async function withWorkspaceManager<T>(
  auth: AuthContext,
  workspace: WorkspaceSummary,
  fn: (manager: LoroDocumentManager) => Promise<T>,
  options?: { offline?: boolean }
): Promise<T> {
  return withCommandWorkspaceManager(auth, workspace, 'session', fn, options);
}

async function listSessionMetasForWorkspace(manager: LoroDocumentManager): Promise<SessionMeta[]> {
  return (await listAliveSessionMetas(manager)).map((entry) => entry.meta);
}

/**
 * Session quotas are cooperative, so the entitlement only has to select the
 * plan (see context/billing-entitlements.md). Caching the in-flight promise
 * keeps create / chat off the network on the prompt hot path — and collapses
 * concurrent callers onto one query — while still noticing a plan change
 * within a minute.
 */
const BILLING_ENTITLEMENT_CACHE_TTL_MS = 60_000;
const billingEntitlementCache = new Map<
  string,
  {
    port: NonNullable<LoroDocumentManager['cloudBilling']>;
    expiresAt: number;
    entitlement: Promise<WorkspaceBillingEntitlement>;
  }
>();

/**
 * After a failed or timed-out read, the plan stays unknown (fail open) for this long
 * without asking again, so a persistently offline machine does not make every
 * command wait for the read deadline. A failure is never cached as a plan.
 */
const BILLING_ENTITLEMENT_RETRY_AFTER_MS = 30_000;
const billingEntitlementRetryAfter = new Map<
  string,
  { port: NonNullable<LoroDocumentManager['cloudBilling']>; until: number }
>();

/** @internal Exported for the quota fail-open tests. */
export async function getWorkspaceBillingEntitlementBestEffort(
  manager: LoroDocumentManager,
  workspace: WorkspaceSummary
): Promise<WorkspaceBillingEntitlement | null> {
  const port = manager.cloudBilling;
  if (!port) {
    return null;
  }
  const now = getServerNow();
  const retryAfter = billingEntitlementRetryAfter.get(workspace.id);
  if (retryAfter?.port === port && retryAfter.until > now) return null;
  let entry = billingEntitlementCache.get(workspace.id);
  if (!entry || entry.port !== port || entry.expiresAt <= now) {
    entry = {
      port,
      expiresAt: now + BILLING_ENTITLEMENT_CACHE_TTL_MS,
      entitlement: port.getWorkspaceEntitlement(workspace.id as WorkspaceId),
    };
    billingEntitlementCache.set(workspace.id, entry);
  }
  try {
    const entitlement = await entry.entitlement;
    billingEntitlementRetryAfter.delete(workspace.id);
    return entitlement;
  } catch (error) {
    // A failure must not be cached for the rest of the TTL.
    if (billingEntitlementCache.get(workspace.id) === entry) {
      billingEntitlementCache.delete(workspace.id);
    }
    billingEntitlementRetryAfter.set(workspace.id, {
      port,
      until: getServerNow() + BILLING_ENTITLEMENT_RETRY_AFTER_MS,
    });
    getLogger('session').warn(
      `Billing entitlement unavailable; allowing local operation: ${formatErrorMessage(error)}`
    );
    return null;
  }
}

function assertQuotaAdmission(admission: BillingQuotaAdmission, kind: SessionQuotaKind): void {
  if (admission.allowed) return;
  throw new Error(formatSessionQuotaRejection(kind, admission));
}

async function assertSessionCreateQuota(args: {
  workspace: WorkspaceSummary;
  manager: LoroDocumentManager;
  sessionId?: SessionId;
}): Promise<void> {
  if (args.sessionId) {
    const existing = await args.manager.repo.getDocMeta(getSessionRoomId(args.sessionId));
    if (existing?.meta && !isLoroRepoDocDeleted(existing)) {
      return;
    }
  }

  // The count is the expensive part, so settle the plan first: an exempt
  // workspace never has to pay for the scan.
  const entitlement = await getWorkspaceBillingEntitlementBestEffort(args.manager, args.workspace);
  if (!entitlement || isBillingQuotaExempt(entitlement)) return;
  // Existence rows already carry the count; materializing every session's meta
  // just to take a length is the expensive way to ask.
  const sessionCount = (await listAliveRoomIds(args.manager, isSessionDocRoomId)).length;
  assertQuotaAdmission(
    evaluateSessionCreateQuota({ ...entitlement, sessionCount }),
    'session_create'
  );
}

export async function checkSessionTurnQuotaAndReadHistory(args: {
  manager: LoroDocumentManager;
  workspace: WorkspaceSummary;
  sessionDoc: SessionDocument;
  userTurnId?: string;
}): Promise<Awaited<ReturnType<typeof readSessionHistoryMetadata>> | undefined> {
  // Settle the entitlement before reading the doc; only checkout-pending workspaces
  // are blocked from sending turns.
  const entitlement = await getWorkspaceBillingEntitlementBestEffort(args.manager, args.workspace);
  if (!entitlement) return undefined;
  const admission = evaluateSessionTurnQuota(entitlement);
  if (admission.allowed) return undefined;
  const backend = await createSessionBackend(args.sessionDoc, await args.sessionDoc.getMetaState());
  const [history, queue] = await Promise.all([
    readSessionHistoryMetadata(backend.history),
    backend.getMessageQueue(),
  ]);
  if (
    args.userTurnId &&
    (history.some((entry) => entry.id === args.userTurnId) ||
      queue.some((item) => item.userTurnId === args.userTurnId))
  ) {
    return history;
  }
  assertQuotaAdmission(admission, 'session_turn');
  return history;
}

export class SessionManagementAccessDeniedError extends Error {
  readonly code = 'SESSION_MANAGEMENT_DENIED';
  readonly retryable = false;
  constructor() {
    super(
      'This session requires machine and project editing access. Read-only access cannot manage it.'
    );
  }
}

/** Metadata management needs editing authority, not machine presence or session authorship. */
export async function assertSessionManagementAccess(args: {
  auth: AuthContext;
  workspace: WorkspaceSummary;
  manager: LoroDocumentManager;
  sessionId: SessionId;
  delegatedRequester?: DelegatedSessionRequester;
}): Promise<SessionMeta> {
  const session = await resolveSessionMetaOrThrow(args.manager, args.sessionId);
  const { nativeOwnerAccess: nativeOwner } = await resolveDaemonTarget({
    auth: args.auth,
    manager: args.manager,
    workspaceId: args.workspace.id as WorkspaceId,
    machineId: session.machineId,
    requesterUserId: resolveSessionRequester(args.auth, undefined, args.delegatedRequester).userId,
  });
  const access =
    nativeOwner !== undefined
      ? { allowed: nativeOwner }
      : await readSessionMachineAccess({
          auth: args.auth,
          workspaceId: args.workspace.id as WorkspaceId,
          machineId: session.machineId,
          delegatedRequester: args.delegatedRequester,
          localProjectId:
            session.project?.kind === 'local' ? session.project.localProjectId : undefined,
        });
  if (!access.allowed) throw new SessionManagementAccessDeniedError();
  const current = await resolveSessionMetaOrThrow(args.manager, args.sessionId);
  if (
    current.machineId !== session.machineId ||
    (current.project?.kind === 'local' ? current.project.localProjectId : null) !==
      (session.project?.kind === 'local' ? session.project.localProjectId : null)
  )
    throw new SessionManagementAccessDeniedError();
  return current;
}

/**
 * Agents may only archive sessions; permanent deletion via CLI requires running
 * outside an agent session and being the conversation owner, workspace owner,
 * or workspace admin (tabs/side chats follow their main conversation).
 */
export function assertCliSessionDeleteAllowed(args: {
  session: Pick<SessionMeta, 'id' | 'userId' | 'parentSessionId'>;
  parentSession?: Pick<SessionMeta, 'id' | 'userId'> | null;
  currentUserId: string;
  workspaceRole: string | null | undefined;
  env?: NodeJS.ProcessEnv;
}): void {
  const env = args.env ?? process.env;
  if (normalizeCliValue(env.LODY_SESSION_ID)) {
    throw new Error(
      'Permanent deletion is not allowed inside an agent session. Use `lody session archive` instead.'
    );
  }
  if (
    !canPermanentlyDeleteSession({
      session: args.session,
      parentSession: args.parentSession,
      currentUserId: args.currentUserId,
      workspaceRole: args.workspaceRole,
      isLocalOnly: false,
    })
  ) {
    throw new Error(
      'Only the conversation owner, workspace owner, or a workspace admin can permanently delete this session.'
    );
  }
}

/**
 * Verifies CLI permanent-deletion access for a discovered target. Verified
 * workspace owners and admins skip the machine/project editing access check;
 * plain members and unknown roles still require machine editing access.
 *
 * In an encrypted workspace, the server's `workspace.role` is never trusted:
 * the role is read fresh from the encrypted runtime's own member ledger.
 */
export async function assertCliSessionDeleteTargetAccess(args: {
  manager: Pick<LoroDocumentManager, 'repo'> &
    Partial<Pick<LoroDocumentManager, 'isEncryptedWorkspace' | 'getVerifiedEncryptedMemberRole'>>;
  targetId: SessionId;
  currentUserId: string;
  workspaceRole: string | null | undefined;
  resolveWorkspaceRole?: () => Promise<string | null | undefined>;
  env?: NodeJS.ProcessEnv;
  assertManagementAccess: (targetId: SessionId) => Promise<SessionMeta>;
}): Promise<void> {
  const env = args.env ?? process.env;
  if (normalizeCliValue(env.LODY_SESSION_ID)) {
    throw new Error(
      'Permanent deletion is not allowed inside an agent session. Use `lody session archive` instead.'
    );
  }
  const effectiveWorkspaceRole = args.manager.isEncryptedWorkspace?.()
    ? ((await args.manager.getVerifiedEncryptedMemberRole?.()) ?? null)
    : args.resolveWorkspaceRole
      ? await args.resolveWorkspaceRole()
      : args.workspaceRole;
  const targetMeta = isWorkspaceAdminRole(effectiveWorkspaceRole)
    ? await resolveSessionMetaOrThrow(args.manager as LoroDocumentManager, args.targetId)
    : await args.assertManagementAccess(args.targetId);
  const parentEntry = targetMeta.parentSessionId
    ? await args.manager.repo.getDocMeta(getSessionRoomId(targetMeta.parentSessionId))
    : undefined;
  const parentSession =
    parentEntry && !isLoroRepoDocDeleted(parentEntry)
      ? ({
          ...(parentEntry.meta as SessionMeta),
          id: targetMeta.parentSessionId!,
        } as SessionMeta)
      : null;
  assertCliSessionDeleteAllowed({
    session: targetMeta,
    parentSession,
    currentUserId: args.currentUserId,
    workspaceRole: effectiveWorkspaceRole,
    env,
  });
}

export async function runSessionOperationWithSyncedMetadata(
  manager: LoroDocumentManager,
  sessionId: SessionId,
  operation: Extract<SessionOperation, 'archive' | 'restore' | 'delete'>,
  assertCanManage: (sessionId: SessionId) => Promise<unknown>,
  options?: {
    onBeforePhase?: (phase: 'preflight' | 'write') => Promise<void>;
  }
): Promise<SessionId[]> {
  const reason = `session.${operation}:${sessionId}`;
  await syncWorkspaceMetaForRead(manager, `${reason}:prewrite`);
  const targets = await readSessionOperationTargets(manager.repo, sessionId, operation);
  const [root, ...descendants] = targets;
  if (operation !== 'archive' && root.isArchived !== true) {
    throw new Error(`Session ${sessionId} is not archived.`);
  }
  // Preflight the entire discovered set before any write or cleanup.
  await options?.onBeforePhase?.('preflight');
  for (const target of targets) await assertCanManage(target.id);
  // Keep the root discoverable if deleting a child fails. Writes are not a
  // transaction; each owning machine observes state and reconciles resources.
  await options?.onBeforePhase?.('write');
  for (const target of operation === 'delete' ? [...targets].reverse() : targets) {
    await assertCanManage(target.id);
    const roomId = getSessionRoomId(target.id);
    if (operation === 'delete') {
      await manager.repo.deleteDoc(roomId);
      await manager.cleanSessionDoc(target.id);
    } else {
      await manager.repo.upsertDocMeta(
        roomId,
        operation === 'archive' ? buildSessionArchiveMetaPatch() : buildSessionRestoreMetaPatch()
      );
    }
  }
  await ensureWorkspaceMetaSynced(manager, reason);
  return descendants.map((session) => session.id);
}

async function syncMachineFlockDocsForRead(
  manager: LoroDocumentManager,
  workspaceId: WorkspaceId,
  machineIds: readonly MachineId[],
  reason: string
): Promise<MachineFlockFreshness> {
  const logger = getLogger('session');
  const results = await Promise.all(
    Array.from(new Set(machineIds)).map(async (machineId): Promise<MachineFlockFreshness> => {
      const daemonTarget = await resolveDaemonTarget({ manager, workspaceId, machineId });
      if (!daemonTarget.isLocalEnvironment && daemonTarget.sameReplica) {
        return {
          confirmed: false,
          error: new FlockSyncUnavailableError({
            message: `Machine Flock read used the local daemon replica without remote confirmation (${reason}:${machineId})`,
            reason: 'local-replica-unconfirmed',
          }),
        };
      }
      try {
        await manager.syncFlockDocOrThrow(getMachineFlockDocId(workspaceId, machineId), {
          reason: `${reason}:${machineId}`,
          requireRemoteConfirmation: true,
        });
        return { confirmed: true };
      } catch (error) {
        logger.warn(
          `Machine Flock freshness sync was not confirmed (${reason}:${machineId}); continuing from the local replica: ${formatErrorMessage(error)}`
        );
        return { confirmed: false, error };
      }
    })
  );
  const failures = results.filter((result) => !result.confirmed);
  return failures.length > 0
    ? { confirmed: false, error: new AggregateError(failures.map((failure) => failure.error)) }
    : { confirmed: true };
}

async function confirmSameReplicaMachineFlockOnMiss(
  manager: LoroDocumentManager,
  workspaceId: WorkspaceId,
  machineId: MachineId,
  currentFreshness: MachineFlockFreshness,
  reason: string
): Promise<{ retried: boolean; freshness: MachineFlockFreshness }> {
  if (currentFreshness.confirmed) {
    return { retried: false, freshness: currentFreshness };
  }
  const daemonTarget = await resolveDaemonTarget({ manager, workspaceId, machineId });
  if (daemonTarget.isLocalEnvironment || !daemonTarget.sameReplica) {
    return { retried: false, freshness: currentFreshness };
  }
  try {
    await manager.syncFlockDocOrThrow(getMachineFlockDocId(workspaceId, machineId), {
      reason: `${reason}:${machineId}`,
      requireRemoteConfirmation: true,
    });
    return { retried: true, freshness: { confirmed: true } };
  } catch (error) {
    getLogger('session').warn(
      `Machine Flock same-replica miss sync was not confirmed (${reason}:${machineId}): ${formatErrorMessage(error)}`
    );
    return {
      retried: false,
      freshness: {
        confirmed: false,
        error: getSyncRetryability(error) === false ? error : currentFreshness.error,
      },
    };
  }
}

export async function resolveLocalProjectRefOrThrow(
  manager: LoroDocumentManager,
  workspaceId: WorkspaceId,
  machineId: MachineId,
  selector: string,
  requestedBranch?: string,
  useWorktree?: boolean
): Promise<ProjectRef> {
  const normalizedSelector = normalizeCliValue(selector);
  if (!normalizedSelector) {
    throw new Error('Missing local project selector.');
  }
  let freshness = await syncMachineFlockDocsForRead(
    manager,
    workspaceId,
    [machineId],
    'session.local-projects'
  );
  let localProjects = Object.values(
    await readMachineLocalProjects(manager.repo, workspaceId, machineId)
  );
  if (
    localProjects.length === 0 ||
    selectLocalProjectsBySelector(localProjects, normalizedSelector).length === 0
  ) {
    const confirmedMiss = await confirmSameReplicaMachineFlockOnMiss(
      manager,
      workspaceId,
      machineId,
      freshness,
      'session.local-projects'
    );
    freshness = confirmedMiss.freshness;
    if (confirmedMiss.retried) {
      localProjects = Object.values(
        await readMachineLocalProjects(manager.repo, workspaceId, machineId)
      );
    }
  }
  if (localProjects.length === 0) {
    assertMachineFlockCacheSufficient(freshness, 'Local project catalog is unavailable.', {
      kind: 'project',
      id: normalizedSelector,
    });
    throw new Error('No local project is registered on this machine for the target workspace.');
  }

  const matches = selectLocalProjectsBySelector(localProjects, normalizedSelector);

  if (matches.length === 0) {
    assertMachineFlockCacheSufficient(
      freshness,
      `Local project is absent from the local replica: ${normalizedSelector}.`,
      { kind: 'project', id: normalizedSelector }
    );
    throw new Error(
      `Local project not found: ${normalizedSelector}. Candidates: ${localProjects
        .map((project) => `${project.name} (${project.id})`)
        .join(', ')}`
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `Local project selector is ambiguous: ${normalizedSelector}. Use a project id instead.`
    );
  }

  const project = matches[0]!;
  const branch = await resolveLocalProjectBranchForCreate(project, requestedBranch, {
    requireGit: useWorktree === true,
  });

  return {
    kind: 'local',
    localProjectId: project.id,
    ...(branch ? { branch } : {}),
    ...(useWorktree === true ? { useWorktree: true } : {}),
  };
}

export async function resolveLocalProjectBranchForCreate(
  project: { rootPath: string },
  requestedBranch?: string,
  options: { requireGit?: boolean } = {}
): Promise<string | undefined> {
  // A direct local-project session runs in the project's current working
  // directory. Capturing its current branch here would turn a harmless
  // snapshot into a later `git switch` if the directory changes before the
  // daemon starts the session. Branch selection is meaningful only when the
  // caller explicitly requested one or when a worktree needs a base ref.
  if (!requestedBranch?.trim() && options.requireGit !== true) {
    return undefined;
  }

  const gitState = await localProjectsLegacy.getLocalProjectGitStateAtRootPath(project.rootPath);
  if (!gitState.git) {
    if (options.requireGit === true) {
      throw new Error('Cannot use --worktree with a local project that is not a git repository.');
    }
    if (requestedBranch) {
      throw new Error('Cannot use --branch with a local project that is not a git repository.');
    }
    return undefined;
  }

  if (gitState.branches.length === 0) {
    if (requestedBranch?.trim()) {
      throw new Error(formatBranchNotFoundError('local', requestedBranch.trim()));
    }
    if (options.requireGit === true) {
      throw new Error('The local project does not have a branch to use as a worktree base.');
    }
    return undefined;
  }

  const branch = resolveBaseBranchPreference({
    preferredBranch: requestedBranch,
    baseBranch: gitState.currentBranch,
    fallbackBranch: gitState.defaultBranch ?? gitState.branches[0],
  });
  // `branch` is either a selector this project reported or a name a human typed
  // as `--branch`. A typed `main` may match both refs/heads/main and
  // refs/remotes/origin/main, so validate it the way git resolves it.
  try {
    await localProjectsLegacy.resolveLocalProjectBranchAtRootPath(project.rootPath, branch, {
      preferLocalOnCollision: true,
    });
  } catch (error) {
    if (error instanceof Error && error.message.includes('Local project branch not found:')) {
      throw new Error(formatBranchNotFoundError('local', branch), { cause: error });
    }
    throw error;
  }
  return branch;
}

function isPathLikeLocalProjectSelector(selector: string): boolean {
  return (
    selector === '.' ||
    selector === '..' ||
    selector.startsWith('./') ||
    selector.startsWith('.\\') ||
    selector.startsWith('../') ||
    selector.startsWith('..\\') ||
    selector.includes('/') ||
    selector.includes('\\') ||
    /^[A-Za-z]:/.test(selector)
  );
}

export function normalizeLocalProjectPathSelector(selector: string): string | undefined {
  const normalizedSelector = normalizeCliValue(selector);
  if (!normalizedSelector || !isPathLikeLocalProjectSelector(normalizedSelector)) {
    return undefined;
  }
  return localProjectsLegacy.normalizeLocalProjectRootPath(normalizedSelector);
}

export function selectLocalProjectsBySelector<T extends LocalProjectSelectorCandidate>(
  localProjects: T[],
  selector: string
): T[] {
  const normalizedSelector = normalizeCliValue(selector);
  if (!normalizedSelector) {
    return [];
  }

  const normalizedPathSelector = normalizeLocalProjectPathSelector(normalizedSelector);
  return localProjects.filter((project) => {
    const projectRootPath = normalizeCliValue(project.rootPath);
    return (
      project.id === normalizedSelector ||
      normalizeCliValue(project.name) === normalizedSelector ||
      projectRootPath === normalizedSelector ||
      (normalizedPathSelector !== undefined &&
        projectRootPath !== undefined &&
        localProjectsLegacy.normalizeLocalProjectRootPath(projectRootPath) ===
          normalizedPathSelector)
    );
  });
}

export function filterAuthorizedLocalProjectCandidates<T extends LocalProjectSelectorCandidate>(
  localProjects: readonly T[],
  authorizedLocalProjectIds: ReadonlySet<string>
): T[] {
  return localProjects.filter((project) => authorizedLocalProjectIds.has(project.id));
}

export function parseCliSessionTarget(raw: string): {
  sessionId: SessionId;
  linkWorkspaceId?: string;
} {
  const trimmed = raw.trim();
  if (!trimmed.includes('://')) {
    return { sessionId: trimmed as SessionId };
  }
  const parsed = parseSessionLink(trimmed);
  if (!parsed) {
    throw new Error(`Invalid session link: ${trimmed}`);
  }
  if (parsed.tabSessionId) {
    throw new Error('Use the child session ID directly instead of a compound tab link.');
  }
  return {
    sessionId: parsed.sessionId as SessionId,
    ...(parsed.workspaceId ? { linkWorkspaceId: parsed.workspaceId } : {}),
  };
}

function resolveCliSessionTarget(sessionIdArg: string | undefined): {
  sessionId: SessionId;
  linkWorkspaceId?: string;
} {
  const rawSessionId =
    normalizeCliValue(sessionIdArg) ?? normalizeCliValue(process.env.LODY_SESSION_ID);
  if (!rawSessionId) {
    throw new Error('Missing session ID. Pass one explicitly or set LODY_SESSION_ID.');
  }
  return parseCliSessionTarget(rawSessionId);
}

function mergeSessionWorkspaceSelector(
  explicitSelector: string | undefined,
  linkWorkspaceId: string | undefined
): string | undefined {
  const normalizedExplicit = resolveWorkspaceSelectorEnv(explicitSelector);
  if (linkWorkspaceId && normalizedExplicit && normalizedExplicit !== linkWorkspaceId) {
    throw new Error(
      `Session link targets workspace ${linkWorkspaceId}, which conflicts with workspace selector ${normalizedExplicit}. Pass --workspace ${linkWorkspaceId} explicitly.`
    );
  }
  return linkWorkspaceId ?? normalizedExplicit;
}

async function resolveWorkspaceForSessionOrThrow(
  auth: AuthContext,
  sessionId: SessionId,
  options?: ResolveWorkspaceForSessionOptions & { linkWorkspaceId?: string }
): Promise<WorkspaceSummary> {
  const offline = typeof options === 'object' && options.offline === true;
  const selector = typeof options === 'string' ? options : options?.workspace;
  const linkWorkspaceId = typeof options === 'object' ? options.linkWorkspaceId : undefined;
  const shouldSync = !offline;
  const syncReason = typeof options === 'object' ? options.reason : undefined;
  const effectiveSelector = mergeSessionWorkspaceSelector(selector, linkWorkspaceId);
  const workspaces = await listWorkspaceCandidates(auth, {
    offline,
    selector: effectiveSelector,
  });
  const sessionExistsInWorkspace = async (workspace: WorkspaceSummary): Promise<boolean> =>
    await withWorkspaceManager(
      auth,
      workspace,
      async (manager) => {
        if (shouldSync) {
          await syncWorkspaceMetaForRead(
            manager,
            syncReason ?? `session.resolve:${sessionId}:${workspace.id}`
          );
        }
        const raw = await manager.repo.getDocMeta(getSessionRoomId(sessionId));
        return !!raw?.meta && !isLoroRepoDocDeleted(raw);
      },
      { offline }
    );

  if (effectiveSelector) {
    const workspace = selectWorkspaceSummary(workspaces, effectiveSelector);
    const exists = await sessionExistsInWorkspace(workspace);
    if (!exists) {
      throw new Error(`Session not found in workspace ${workspace.id}: ${sessionId}`);
    }
    return workspace;
  }

  if (workspaces.length === 1) {
    const workspace = workspaces[0]!;
    const exists = await sessionExistsInWorkspace(workspace);
    if (!exists) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    return workspace;
  }

  const matches: WorkspaceSummary[] = [];
  for (const workspace of workspaces) {
    const exists = await sessionExistsInWorkspace(workspace);
    if (exists) {
      matches.push(workspace);
    }
  }

  if (matches.length === 0) {
    throw new Error(`Session not found: ${sessionId}`);
  }
  if (matches.length > 1) {
    throw new Error(
      `Session ${sessionId} exists in multiple workspaces. Pass --workspace to disambiguate.`
    );
  }
  return matches[0]!;
}

async function syncSessionReadData(
  manager: LoroDocumentManager,
  sessionId: SessionId,
  offline: boolean | undefined,
  reason: string
): Promise<void> {
  if (offline === true) {
    return;
  }
  await syncWorkspaceMetaForRead(manager, `${reason}:meta`);
  await syncDocForRead(manager, getSessionRoomId(sessionId), `${reason}:doc`);
}

async function resolveSessionMetaOrThrow(
  manager: LoroDocumentManager,
  sessionId: SessionId
): Promise<SessionMeta> {
  const raw = await manager.repo.getDocMeta(getSessionRoomId(sessionId));
  if (!raw?.meta || isLoroRepoDocDeleted(raw)) {
    throw new Error(`Session not found: ${sessionId}`);
  }
  return raw.meta as SessionMeta;
}

async function resolveRunningAssistantTurnId(
  manager: LoroDocumentManager,
  sessionId: SessionId
): Promise<string | undefined> {
  const sessionDoc = await manager.getOrCreateSessionDoc(sessionId);
  const backend = await createSessionBackend(sessionDoc, await sessionDoc.getMetaState());
  const history = await readSessionHistoryMetadata(backend.history);
  return resolveActiveAssistantTurnId(history)?.trim();
}

export async function appendUserPromptHistory(args: {
  sessionDoc: SessionDocument;
  prompt: string;
  userId: string;
  inputConfig?: SessionHistoryInput['inputConfig'];
  author?: MessageAuthor;
  inputBlocks?: SessionInputBlock[];
  preallocatedId?: string;
  /** History the caller already read, so the idempotency check can skip a re-read. */
  knownHistory?: readonly SessionHistory[];
  /** Offer the turn to a running turn: write `pending_apply` without activation. */
  steer?: boolean;
  /** Encrypted same-machine derivation root; part of the signed input. */
  derivedFrom?: { sessionId: string; userTurnId: string };
  /** Encrypted: this machine's signed intent for the input, written in the same commit. */
  signMachineInput?: (input: {
    sessionId: string;
    targetMachineId: string;
    userTurnId: string;
    inputConfig: unknown;
    derivedFrom?: unknown;
  }) => Promise<string | undefined>;
}): Promise<{
  id: string;
  timestamp: string;
  inputConfig?: SessionTurnInputConfig;
  existingStatus?: SessionHistory['status'];
}> {
  const { sessionDoc, prompt, userId, inputConfig, preallocatedId } = args;
  const historyId = preallocatedId?.trim() || uuidV4();
  const backend = await createSessionBackend(sessionDoc, await sessionDoc.getMetaState());
  if (preallocatedId) {
    const candidate = args.knownHistory?.find((entry) => entry.id === historyId);
    const existing = candidate ?? (await readHistoryEntry(backend, historyId));
    if (existing) {
      if (
        existing.role !== 'user' ||
        !isDeepStrictEqual(
          JSON.parse(JSON.stringify(existing.items)),
          JSON.parse(
            JSON.stringify(
              inputBlocksToHistoryItems(args.inputBlocks ?? buildCommandInputBlocks(prompt))
            )
          )
        ) ||
        !isDeepStrictEqual(
          JSON.parse(JSON.stringify(normalizeSessionTurnInputConfig(existing.inputConfig) ?? {})),
          JSON.parse(JSON.stringify(normalizeSessionTurnInputConfig(inputConfig) ?? {}))
        )
      ) {
        throw new Error(`Preallocated user turn id is already used: ${historyId}`);
      }
      return {
        id: historyId,
        timestamp: existing.timestamp,
        ...(existing.inputConfig ? { inputConfig: existing.inputConfig } : {}),
        existingStatus: existing.status,
      };
    }
  }
  const timestamp = new Date(getServerNow()).toISOString();
  const entry: SessionHistoryInput = {
    id: historyId,
    role: 'user',
    author: args.author ?? { v: 1, kind: 'human', userId },
    timestamp,
    status: args.steer ? 'pending_apply' : 'pending',
    read: false,
    userId,
    items: inputBlocksToHistoryItems(args.inputBlocks ?? buildCommandInputBlocks(prompt)),
    inputConfig,
    ...(args.derivedFrom ? { derivedFrom: args.derivedFrom } : {}),
    fileDiff: [],
    finished: true,
  };
  if (args.signMachineInput && inputConfig) {
    const meta = await sessionDoc.getMetaState();
    const e2eeIntent = meta?.machineId
      ? await args.signMachineInput({
          sessionId: meta.id,
          targetMachineId: meta.machineId,
          userTurnId: historyId,
          inputConfig,
          ...(args.derivedFrom ? { derivedFrom: args.derivedFrom } : {}),
        })
      : undefined;
    if (e2eeIntent) entry.e2eeIntent = e2eeIntent;
  }
  if (args.steer) await backend.appendHistoryTurn(entry);
  else await backend.appendUserTurn(entry);
  return {
    id: historyId,
    timestamp,
    ...(inputConfig ? { inputConfig: inputConfig as SessionTurnInputConfig } : {}),
  };
}

function buildCliHistoryInputConfig(args: {
  mcpServerIds?: string[];
  inputBlocks?: SessionInputBlock[];
  memory?: import('@lody/shared').MemoryBinding;
  prompt: string;
  cliType: SessionMeta['cliType'];
  agentType: SessionMeta['agentType'];
  modeId?: string;
  modelId?: string;
  configOptionValues?: Record<string, string | boolean>;
  resume?: ACPSessionConfig['resume'];
  chainDepth?: number;
}): NonNullable<SessionHistoryInput['inputConfig']> {
  return {
    mcpServerIds: normalizeMcpServerIdSelection(args.mcpServerIds),
    memory: args.memory,
    ...(args.inputBlocks?.some((block) => block.type !== 'text')
      ? { inputBlocks: args.inputBlocks }
      : {}),
    prompt: args.prompt,
    cliType: args.cliType,
    agentType: args.agentType,
    modeId: args.modeId,
    modelId: args.modelId,
    configOptionValues:
      args.configOptionValues && Object.keys(args.configOptionValues).length > 0
        ? args.configOptionValues
        : undefined,
    resume: args.resume,
    chainDepth: args.chainDepth,
  };
}

export type ResolvedTurnDispatchConfig = {
  mcpServerIds?: string[];
  memory?: import('@lody/shared').MemoryBinding;
  modeId?: string;
  modelId?: string;
  configOptionValues?: Record<string, string | boolean>;
  /** Internal provenance for the builtin mode derived before Operation acceptance. */
  builtinDefaultModeId?: string;
  /** Legacy inherited-mode provenance; new configs use inheritedDispatchConfig. */
  inheritedBuiltinDefaultModeId?: string;
  /** Accepted inherited selections, kept distinct from current explicit choices on replay. */
  inheritedDispatchConfig?: Pick<
    ResolvedTurnDispatchConfig,
    'modeId' | 'modelId' | 'configOptionValues'
  >;
  /** Prevent create replay from re-reading mutable defaults from the requester history. */
  inheritSessionDefaults?: false;
  /**
   * Upgrade compatibility for Operations accepted before per-target configs
   * were stored. Filter this frozen requester input against the resolved target
   * agent kind before treating it as inherited defaults.
   */
  frozenInheritedInputConfig?: SessionTurnInputConfig;
  /**
   * Semantic run-config selection (model / reasoning effort / fast / plan) that
   * only becomes concrete ACP ids once the target agent's capabilities are
   * known. Resolved by `applyAgentRunConfigSelection` before validation.
   *
   * Session creation only. Chat follow-ups do not resolve it: omitted
   * mode/model/options inherit from the target Session's last recorded turn.
   */
  runConfig?: AgentRunConfigSelection;
};

/**
 * Turns a semantic run-config selection into the concrete mode/model/config
 * option values the target agent advertises. Explicit ids on the config win over
 * the semantic selection only where the selection produced nothing.
 *
 * Returns the ids the resolver validated against the TARGET model so the caller
 * can exclude them from the probed-model snapshot check, plus any selection that
 * could not be verified offline.
 */
export function applyAgentRunConfigSelection(
  config: ResolvedTurnDispatchConfig,
  capability: AcpCapabilityCacheEntry | undefined,
  freshness: MachineFlockFreshness = { confirmed: true },
  inheritedModelId?: string
): {
  config: ResolvedTurnDispatchConfig;
  validatedConfigIds: ReadonlySet<string>;
  unverifiedSelections: readonly string[];
} {
  const { runConfig, ...rest } = config;
  if (!hasAgentRunConfigSelection(runConfig)) {
    return { config: rest, validatedConfigIds: new Set(), unverifiedSelections: [] };
  }
  const explicitModelId =
    runConfig?.modelId ??
    rest.modelId ??
    getTurnSelectorConfigOptionValue(rest.configOptionValues, capability, 'model');
  const resolved = validateWithMachineFlockFreshness(
    freshness,
    () =>
      resolveAgentRunConfigSelection(
        {
          ...runConfig,
          modelId: explicitModelId ?? inheritedModelId,
        },
        capability
      ),
    { kind: 'ACP run config', id: runConfig.modelId }
  );
  const explicitModeId =
    rest.modeId ?? getTurnSelectorConfigOptionValue(rest.configOptionValues, capability, 'mode');
  // A legacy Plan control occupies the same ACP mode selector as permission.
  // Independent plan_mode options do not produce resolved.modeId.
  if (resolved.modeId && explicitModeId && resolved.modeId !== explicitModeId) {
    throw new Error(
      `Plan mode requires ACP mode ${resolved.modeId}, which conflicts with explicit mode ${explicitModeId}.`
    );
  }
  const configOptionValues = {
    ...(rest.configOptionValues ?? {}),
    ...(resolved.configOptionValues ?? {}),
  };
  return {
    config: {
      ...((resolved.modeId ?? rest.modeId) ? { modeId: resolved.modeId ?? rest.modeId } : {}),
      ...(explicitModelId !== undefined ? { modelId: resolved.modelId ?? explicitModelId } : {}),
      ...(Object.keys(configOptionValues).length > 0 ? { configOptionValues } : {}),
    },
    validatedConfigIds: new Set(resolved.validatedConfigIds ?? []),
    unverifiedSelections: resolved.unverifiedSelections ?? [],
  };
}

function resolveStructuredOutputTimeoutMs(timeoutSeconds: number | undefined): number {
  return (timeoutSeconds ?? 600) * 1_000;
}

function parseConfigOptionAssignments(
  values: string[] | undefined
): Record<string, string | boolean> | undefined {
  const result: Record<string, string | boolean> = {};
  for (const value of values ?? []) {
    const separator = value.indexOf('=');
    if (separator <= 0) {
      throw new Error(`Invalid --config-option value: ${value}. Expected key=value.`);
    }
    const key = value.slice(0, separator).trim();
    const rawValue = value.slice(separator + 1).trim();
    if (!key) {
      throw new Error(`Invalid --config-option value: ${value}. Key is empty.`);
    }
    if (rawValue === 'true') {
      result[key] = true;
    } else if (rawValue === 'false') {
      result[key] = false;
    } else {
      result[key] = rawValue;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function resolveTurnDispatchConfig(args: {
  mode?: string;
  model?: string;
  configOption?: string[];
  mcpServerIds?: string;
}): ResolvedTurnDispatchConfig {
  const modeId = normalizeCliValue(args.mode);
  const modelId = normalizeCliValue(args.model);

  return {
    modeId: modeId ?? undefined,
    modelId: modelId ?? undefined,
    configOptionValues: parseConfigOptionAssignments(args.configOption),
    ...(args.mcpServerIds !== undefined
      ? { mcpServerIds: parseCliMcpServerIds(args.mcpServerIds) }
      : {}),
  };
}

export function parseCliMcpServerIds(value: string): string[] {
  const parsed: unknown = JSON.parse(value);
  if (
    !Array.isArray(parsed) ||
    parsed.length > 1000 ||
    parsed.some((id) => typeof id !== 'string' || !id.trim() || id.length > 256)
  ) {
    throw new Error('--mcp-server-ids must be a JSON array of MCP ids (use [] for none).');
  }
  return normalizeMcpServerIdSelection(parsed) ?? [];
}

function findTurnConfigOptionByCategory(
  capability: AcpCapabilityCacheEntry | undefined,
  category: 'mode' | 'model'
): AcpConfigOptionSummary | undefined {
  return capability?.configOptions?.find((option) => option.category === category);
}

function getTurnSelectorConfigOptionValue(
  values: Record<string, string | boolean> | undefined,
  capability: AcpCapabilityCacheEntry | undefined,
  category: 'mode' | 'model'
): string | undefined {
  const optionId = findTurnConfigOptionByCategory(capability, category)?.id ?? category;
  const value = values?.[optionId];
  return typeof value === 'string' ? value : undefined;
}

export function withBuiltinDefaultTurnMode(
  config: ResolvedTurnDispatchConfig,
  target: Pick<SessionMeta, 'cliType' | 'agentType'>,
  capability?: AcpCapabilityCacheEntry
): ResolvedTurnDispatchConfig {
  if (
    config.modeId ||
    getTurnSelectorConfigOptionValue(config.configOptionValues, capability, 'mode')
  ) {
    return config;
  }
  const modeId = getBuiltinDefaultModeId(target.cliType, target.agentType);
  if (!modeId) {
    return config;
  }
  // Match the UI selector: only apply Lody's builtin default when the adapter
  // actually offers that mode. Grok used to inherit Codex `agent` and Role/MCP
  // creates then failed with "Unsupported ACP mode for the selected agent".
  if (capability && !getSupportedTurnSelectorIds(capability, 'mode').has(modeId)) {
    return config;
  }
  return { ...config, modeId };
}

/**
 * The inherited permission policy (`_permission` options such as Grok's
 * `permission_mode`, or a `mode`-category option). Unlike effort and Fast it
 * does not depend on the model, so a model switch or a partial option override
 * must not silently reset it to the agent's default.
 */
function pickPermissionConfigOptionValues(
  values: Record<string, string | boolean> | undefined,
  capability: AcpCapabilityCacheEntry | undefined
): Record<string, string | boolean> | undefined {
  if (!values) return undefined;
  const permissionIds = new Set(
    (capability?.configOptions ?? [])
      .filter((option) => option.category === '_permission' || option.category === 'mode')
      .map((option) => option.id)
  );
  const picked = Object.fromEntries(Object.entries(values).filter(([id]) => permissionIds.has(id)));
  return Object.keys(picked).length > 0 ? picked : undefined;
}

function mergeTurnDispatchConfig(
  explicitConfig: ResolvedTurnDispatchConfig,
  fallbackConfig: ResolvedTurnDispatchConfig | undefined,
  capability: AcpCapabilityCacheEntry | undefined
): ResolvedTurnDispatchConfig {
  const inheritedPermission = pickPermissionConfigOptionValues(
    fallbackConfig?.configOptionValues,
    capability
  );
  return {
    mcpServerIds: explicitConfig.mcpServerIds,
    memory: explicitConfig.memory ?? fallbackConfig?.memory,
    modeId: explicitConfig.modeId ?? fallbackConfig?.modeId,
    modelId: explicitConfig.modelId ?? fallbackConfig?.modelId,
    configOptionValues: explicitConfig.configOptionValues
      ? { ...inheritedPermission, ...explicitConfig.configOptionValues }
      : fallbackConfig?.configOptionValues,
  };
}

function readFrozenInheritedTurnConfig(
  config: ResolvedTurnDispatchConfig,
  target: Pick<SessionMeta, 'cliType' | 'agentType'>
): ResolvedTurnDispatchConfig['inheritedDispatchConfig'] {
  const snapshot = config.inheritedDispatchConfig;
  const legacyMode =
    config.inheritedBuiltinDefaultModeId ===
    getBuiltinDefaultModeId(target.cliType, target.agentType)
      ? config.inheritedBuiltinDefaultModeId
      : undefined;
  const modeId = snapshot?.modeId ?? legacyMode;
  const inherited = {
    ...(modeId !== undefined && config.modeId === modeId ? { modeId } : {}),
    ...(snapshot?.modelId !== undefined && config.modelId === snapshot.modelId
      ? { modelId: snapshot.modelId }
      : {}),
    ...(snapshot?.configOptionValues !== undefined &&
    isDeepStrictEqual(config.configOptionValues, snapshot.configOptionValues)
      ? { configOptionValues: snapshot.configOptionValues }
      : {}),
  };
  return Object.keys(inherited).length ? inherited : undefined;
}

function removeShadowedInheritedSelectors(
  inherited: ResolvedTurnDispatchConfig | undefined,
  requested: ResolvedTurnDispatchConfig,
  capability: AcpCapabilityCacheEntry | undefined
): void {
  if (!inherited) return;
  for (const category of ['mode', 'model'] as const) {
    const key = category === 'mode' ? 'modeId' : 'modelId';
    if (getTurnSelectorConfigOptionValue(requested.configOptionValues, capability, category)) {
      delete inherited[key];
    }
    if (requested[key] !== undefined && inherited.configOptionValues) {
      delete inherited.configOptionValues[
        findTurnConfigOptionByCategory(capability, category)?.id ?? category
      ];
    }
  }
  if (inherited.configOptionValues && Object.keys(inherited.configOptionValues).length === 0) {
    delete inherited.configOptionValues;
  }
}

function validateConfigOptionValue(
  option: AcpConfigOptionSummary,
  value: string | boolean
): string | undefined {
  if (option.type === 'boolean') {
    return typeof value === 'boolean'
      ? undefined
      : `Config option "${option.id}" expects a boolean value.`;
  }
  if (typeof value !== 'string') {
    return `Config option "${option.id}" expects a select value.`;
  }
  if (!option.options.some((candidate) => candidate.value === value)) {
    return `Invalid value for config option "${option.id}": ${value}. Allowed values: ${option.options
      .map((candidate) => candidate.value)
      .join(', ')}.`;
  }
  return undefined;
}

export function validateTurnConfigOptionValues(
  values: Record<string, string | boolean> | undefined,
  capability: AcpCapabilityCacheEntry | undefined,
  /**
   * Ids already validated against the model actually being selected. The
   * capability's `configOptions` only describe the probed model, so re-checking
   * them here would reject values that are valid for the target model.
   */
  skipIds?: ReadonlySet<string>,
  freshness: MachineFlockFreshness = { confirmed: true },
  options?: { skipModelValidation?: boolean }
): void {
  const entries = Object.entries(values ?? {}).filter(([id]) => !skipIds?.has(id));
  if (entries.length === 0) {
    return;
  }
  const optionsById = new Map(
    (capability?.configOptions ?? []).map((option) => [option.id, option])
  );
  const isModelSelectorEntry = (id: string, option?: AcpConfigOptionSummary) =>
    option?.category === 'model' || (!option && id === 'model');
  if (options?.skipModelValidation) {
    for (const [id, value] of entries) {
      if (isModelSelectorEntry(id, optionsById.get(id)) && typeof value !== 'string') {
        throw new SessionRunConfigValidationError(
          `Config option "${id}" expects a select value.`,
          'agent_config'
        );
      }
    }
  }
  const checkedEntries = options?.skipModelValidation
    ? entries.filter(([id]) => !isModelSelectorEntry(id, optionsById.get(id)))
    : entries;
  if (checkedEntries.length === 0) {
    return;
  }
  if (!capability?.configOptions) {
    assertMachineFlockCacheSufficient(
      freshness,
      'ACP config options are unavailable in the local replica.',
      { kind: 'ACP option', id: checkedEntries[0]?.[0] }
    );
    throw new Error('ACP config options are unavailable for the selected agent.');
  }
  for (const [id, value] of checkedEntries) {
    const option = optionsById.get(id);
    if (!option) {
      assertMachineFlockCacheSufficient(
        freshness,
        `ACP config option is absent from the local replica: ${id}.`,
        { kind: 'ACP option', id }
      );
      throw new SessionRunConfigValidationError(
        `Unknown ACP config option for the selected agent: ${id}.`,
        isAcpPermissionConfigOption({ id }) || id === 'mode' ? 'permission' : 'agent_config'
      );
    }
    const error = validateConfigOptionValue(option, value);
    if (error) {
      if (option.type === 'select' && typeof value === 'string') {
        assertMachineFlockCacheSufficient(freshness, error, { kind: 'ACP option', id });
      }
      throw new SessionRunConfigValidationError(
        error,
        option.category === 'mode' || option.category === '_permission'
          ? 'permission'
          : 'agent_config'
      );
    }
  }
}

function validateModelDependentTurnConfigOptionValues(
  values: Record<string, string | boolean> | undefined,
  capability: AcpCapabilityCacheEntry | undefined,
  targetModelId: string | undefined,
  freshness: MachineFlockFreshness = { confirmed: true }
): ReadonlySet<string> {
  const validatedIds = new Set<string>();
  if (!values || !capability || !targetModelId) {
    return validatedIds;
  }
  const probedModelId = findTurnConfigOptionByCategory(capability, 'model')?.currentValue;
  const optionsById = new Map(
    (withAcpConfigOptionsForModel(capability, targetModelId).configOptions ?? []).map((option) => [
      option.id,
      option,
    ])
  );
  const efforts = getAcpModelEffortChoices(capability, targetModelId);
  const declaredSpeedTiers = getAcpModelSpeedTiers(capability, targetModelId);
  const declaredFast = getAcpModelFastSupport(capability, targetModelId);
  for (const [id, value] of Object.entries(values)) {
    if (isTurnEffortEntry(optionsById, id, capability)) {
      if (typeof value !== 'string') {
        throw new SessionRunConfigValidationError(
          `Config option "${id}" expects a select value.`,
          'agent_config'
        );
      }
      if (efforts !== undefined) {
        if (!efforts.includes(value)) {
          assertMachineFlockCacheSufficient(
            freshness,
            `Reasoning effort is absent from the local replica for model ${targetModelId}.`,
            { kind: 'ACP option', id }
          );
          throw new SessionRunConfigValidationError(
            efforts.length === 0
              ? `Model ${targetModelId} does not offer a reasoning effort option.`
              : `Invalid reasoning effort for model ${targetModelId}: ${String(value)}. Allowed values: ${efforts.join(', ')}.`,
            'agent_config'
          );
        }
        validatedIds.add(id);
      } else if (targetModelId !== probedModelId) {
        validatedIds.add(id);
      }
    } else if (isAcpFastModeConfigId(id)) {
      const option = optionsById.get(id);
      const isNamedSpeedTier =
        value === ACP_FAST_MODE_VALUE_FAST || value === ACP_FAST_MODE_VALUE_ULTRAFAST;
      if (isNamedSpeedTier) {
        if (declaredSpeedTiers !== undefined) {
          if (!declaredSpeedTiers.includes(value)) {
            assertMachineFlockCacheSufficient(
              freshness,
              `Speed tier ${value} is unavailable in the local replica for model ${targetModelId}.`,
              { kind: 'ACP option', id }
            );
            throw new SessionRunConfigValidationError(
              declaredSpeedTiers.length === 0
                ? `Model ${targetModelId} does not offer fast mode.`
                : `Invalid speed tier for model ${targetModelId}: ${value}. Allowed values: ${[ACP_CONFIG_OPTION_OFF_VALUE, ...declaredSpeedTiers].join(', ')}.`,
              'agent_config'
            );
          }
          validatedIds.add(id);
          continue;
        }
        if (targetModelId !== probedModelId) {
          validatedIds.add(id);
          continue;
        }
      }
      if (option?.type === 'boolean' && typeof value !== 'boolean') {
        throw new SessionRunConfigValidationError(
          `Config option "${id}" expects a boolean value.`,
          'agent_config'
        );
      }
      if (option?.type === 'select') {
        if (typeof value !== 'string' && typeof value !== 'boolean') {
          throw new SessionRunConfigValidationError(
            `Config option "${id}" expects a select value.`,
            'agent_config'
          );
        }
        if (typeof value === 'boolean') {
          if (declaredFast === false && value === true) {
            assertMachineFlockCacheSufficient(
              freshness,
              `Fast mode is unavailable in the local replica for model ${targetModelId}.`,
              { kind: 'ACP option', id }
            );
            throw new SessionRunConfigValidationError(
              `Model ${targetModelId} does not offer fast mode.`,
              'agent_config'
            );
          }
          validatedIds.add(id);
          continue;
        }
        if (isAcpNormalSpeedAlias(value)) {
          validatedIds.add(id);
          continue;
        }
        // A custom raw select value has no model-independent toggle meaning.
        // Leave its membership validation to the ordinary catalog validator.
        if (value !== ACP_CONFIG_OPTION_ON_VALUE) {
          continue;
        }
      } else if (
        typeof value !== 'boolean' &&
        value !== ACP_CONFIG_OPTION_ON_VALUE &&
        !isAcpNormalSpeedAlias(value)
      ) {
        throw new SessionRunConfigValidationError(
          `Config option "${id}" expects a boolean or on/off value.`,
          'agent_config'
        );
      }
      // Off on a model without Fast is already the case; on cannot happen.
      if (declaredFast === false && (value === true || value === ACP_CONFIG_OPTION_ON_VALUE)) {
        assertMachineFlockCacheSufficient(
          freshness,
          `Fast mode is unavailable in the local replica for model ${targetModelId}.`,
          { kind: 'ACP option', id }
        );
        throw new SessionRunConfigValidationError(
          `Model ${targetModelId} does not offer fast mode.`,
          'agent_config'
        );
      }
      // The probe's snapshot says nothing about the target model's Fast; a
      // declared Fast, or an unknown one, is left to the agent at dispatch.
      if (declaredFast !== undefined || targetModelId !== probedModelId) {
        validatedIds.add(id);
      }
    }
  }
  return validatedIds;
}

function isTurnEffortEntry(
  optionsById: ReadonlyMap<string, AcpConfigOptionSummary>,
  id: string,
  capability?: AcpCapabilityCacheEntry
): boolean {
  const knownOption =
    optionsById.get(id) ?? capability?.configOptions?.find((option) => option.id === id);
  return (
    isAcpThoughtLevelConfigOption(knownOption ?? { id }) ||
    id === 'effort' ||
    id === 'thought_level'
  );
}

export function filterCompatibleTurnConfigOptionValues(
  values: Record<string, string | boolean> | undefined,
  capability: AcpCapabilityCacheEntry | undefined,
  targetModelId?: string
): Record<string, string | boolean> | undefined {
  if (!values || !capability) {
    return undefined;
  }
  const optionsById = new Map(
    (withAcpConfigOptionsForModel(capability, targetModelId).configOptions ?? []).map((option) => [
      option.id,
      option,
    ])
  );
  const probedModelId = findTurnConfigOptionByCategory(capability, 'model')?.currentValue;
  const efforts = getAcpModelEffortChoices(capability, targetModelId);
  const speedTiers = getAcpModelSpeedTiers(capability, targetModelId);
  const fastSupport = getAcpModelFastSupport(capability, targetModelId);
  // A different (or unknown) probe model cannot invalidate the target's
  // recorded controls. Without per-model data, preserve them for runtime.
  const keepUnverified =
    targetModelId !== probedModelId ||
    getDeclaredModelControls(capability, targetModelId) !== undefined;
  const compatible = Object.fromEntries(
    Object.entries(values).filter(([id, value]) => {
      if (targetModelId) {
        if (isTurnEffortEntry(optionsById, id, capability)) {
          if (efforts !== undefined) return typeof value === 'string' && efforts.includes(value);
          if (keepUnverified) return typeof value === 'string';
        } else if (isAcpFastModeConfigId(id)) {
          if (speedTiers !== undefined) {
            if (speedTiers.length === 0) return false;
            if (value === ACP_FAST_MODE_VALUE_ULTRAFAST) {
              return speedTiers.includes(ACP_FAST_MODE_VALUE_ULTRAFAST);
            }
            if (value === ACP_FAST_MODE_VALUE_FAST) {
              return speedTiers.includes(ACP_FAST_MODE_VALUE_FAST);
            }
            if (isAcpNormalSpeedAlias(value)) {
              return true;
            }
          }
          // A model known without Fast has nothing to carry a Fast value to.
          if (fastSupport === false) return false;
          if (keepUnverified) {
            return (
              typeof value === 'boolean' ||
              value === ACP_CONFIG_OPTION_ON_VALUE ||
              isAcpNormalSpeedAlias(value) ||
              value === ACP_FAST_MODE_VALUE_FAST ||
              value === ACP_FAST_MODE_VALUE_ULTRAFAST
            );
          }
        }
      }
      const option = optionsById.get(id);
      return option !== undefined && validateConfigOptionValue(option, value) === undefined;
    })
  );
  return Object.keys(compatible).length > 0 ? compatible : undefined;
}

function getSupportedTurnSelectorIds(
  capability: AcpCapabilityCacheEntry | undefined,
  category: 'mode' | 'model'
): Set<string> {
  const ids = new Set<string>(
    category === 'mode'
      ? (capability?.modes ?? []).map((mode) => mode.id)
      : (capability?.models ?? []).map((model) => model.modelId)
  );
  for (const option of capability?.configOptions ?? []) {
    if (option.category !== category || option.type !== 'select') {
      continue;
    }
    for (const candidate of option.options) {
      if (typeof candidate.value === 'string') {
        ids.add(candidate.value);
      }
    }
  }
  return ids;
}

export function validateTurnModeAndModel(
  config: Pick<ResolvedTurnDispatchConfig, 'modeId' | 'modelId'>,
  capability: AcpCapabilityCacheEntry | undefined,
  freshness: MachineFlockFreshness = { confirmed: true },
  options?: { skipModelValidation?: boolean }
): void {
  if (config.modeId && !getSupportedTurnSelectorIds(capability, 'mode').has(config.modeId)) {
    assertMachineFlockCacheSufficient(
      freshness,
      `ACP mode is absent from the local replica: ${config.modeId}.`,
      { kind: 'ACP mode', id: config.modeId }
    );
    const message = `Unsupported ACP mode for the selected agent: ${config.modeId}.`;
    if (capability) throw new SessionRunConfigValidationError(message, 'permission');
    throw new Error(message);
  }
  if (
    !options?.skipModelValidation &&
    config.modelId &&
    !getSupportedTurnSelectorIds(capability, 'model').has(config.modelId)
  ) {
    assertMachineFlockCacheSufficient(
      freshness,
      `ACP model is absent from the local replica: ${config.modelId}.`,
      { kind: 'ACP model', id: config.modelId }
    );
    const message = `Unsupported ACP model for the selected agent: ${config.modelId}.`;
    if (capability) throw new SessionRunConfigValidationError(message, 'agent_config');
    throw new Error(message);
  }
}

export function filterCompatibleInheritedTurnConfig(
  config: ResolvedTurnDispatchConfig | undefined,
  capability: AcpCapabilityCacheEntry | undefined,
  targetModelId?: string
): ResolvedTurnDispatchConfig | undefined {
  if (!config) {
    return undefined;
  }
  const supportedModes = getSupportedTurnSelectorIds(capability, 'mode');
  const supportedModels = getSupportedTurnSelectorIds(capability, 'model');
  const modelId =
    config.modelId && supportedModels.has(config.modelId) ? config.modelId : undefined;
  const rawModelId = getTurnSelectorConfigOptionValue(
    config.configOptionValues,
    capability,
    'model'
  );
  const configOptionValues = filterCompatibleTurnConfigOptionValues(
    config.configOptionValues,
    capability,
    targetModelId ??
      modelId ??
      (rawModelId && supportedModels.has(rawModelId) ? rawModelId : undefined)
  );
  return {
    ...(config.modeId && supportedModes.has(config.modeId) ? { modeId: config.modeId } : {}),
    ...(modelId ? { modelId } : {}),
    ...(configOptionValues ? { configOptionValues } : {}),
  };
}

function warnDroppedInheritedMachineFlockSelections(args: {
  freshness: MachineFlockFreshness;
  inherited: ResolvedTurnDispatchConfig | undefined;
  compatible: ResolvedTurnDispatchConfig | undefined;
  requested: ResolvedTurnDispatchConfig;
  capability: AcpCapabilityCacheEntry | undefined;
}): void {
  if (args.freshness.confirmed || !args.inherited) return;
  let dropped = false;
  for (const category of ['mode', 'model'] as const) {
    const key = category === 'mode' ? 'modeId' : 'modelId';
    const inheritedId = args.inherited[key];
    if (
      inheritedId &&
      args.requested[key] === undefined &&
      getTurnSelectorConfigOptionValue(
        args.requested.configOptionValues,
        args.capability,
        category
      ) === undefined &&
      args.compatible?.[key] !== inheritedId
    ) {
      dropped = true;
    }
  }
  if (args.requested.configOptionValues === undefined) {
    for (const [id, value] of Object.entries(args.inherited.configOptionValues ?? {})) {
      const shadowed = (['mode', 'model'] as const).some((category) => {
        const key = category === 'mode' ? 'modeId' : 'modelId';
        return (
          args.requested[key] !== undefined &&
          id === (findTurnConfigOptionByCategory(args.capability, category)?.id ?? category)
        );
      });
      if (!shadowed && args.compatible?.configOptionValues?.[id] !== value) {
        dropped = true;
      }
    }
  }
  if (dropped) {
    getLogger('session').warn(
      'Dropped incompatible inherited ACP selections after an unconfirmed catalog read.'
    );
  }
}

type AgentAcpCapabilityReadArgs = {
  manager: LoroDocumentManager;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  agentConfigId?: AgentConfigMeta['id'];
  /** Omission means the caller has no launch-source context; explicit undefined means no override. */
  runtimeOverrides?: BuiltinRuntimeOverrides;
  localOnly?: boolean;
};

async function readAgentAcpCapabilityFromRepo(
  args: AgentAcpCapabilityReadArgs
): Promise<AcpCapabilityCacheEntry | undefined> {
  if (!args.agentConfigId) {
    return undefined;
  }
  const handle = await openMachineAgentRows(args.manager.repo, args.workspaceId, args.machineId);
  const capabilities = getMachineFlockAcpCapabilities(
    readMachineFlockRowsFromFlock(handle.flock, {
      families: ACP_CAPABILITY_ROW_FAMILIES,
    })
  );
  const cached = capabilities[getAcpCapabilityCacheKey(args.agentConfigId)];
  return 'runtimeOverrides' in args
    ? getReadableAcpCapabilityCacheEntryForRuntimeOverrides(cached, args.runtimeOverrides)
    : getReadableAcpCapabilityCacheEntry(cached);
}

async function readAgentAcpCapabilitySnapshot(args: AgentAcpCapabilityReadArgs): Promise<{
  capability: AcpCapabilityCacheEntry | undefined;
  freshness: MachineFlockFreshness;
}> {
  if (!args.agentConfigId) {
    return { capability: undefined, freshness: { confirmed: true } };
  }
  if (args.localOnly) {
    return {
      capability: await readAgentAcpCapabilityFromRepo(args),
      freshness: { confirmed: true },
    };
  }
  const daemonTarget = await resolveDaemonTarget({
    manager: args.manager,
    workspaceId: args.workspaceId,
    machineId: args.machineId,
  });
  if (!daemonTarget.isLocalEnvironment && daemonTarget.sameReplica) {
    const localCapability = await readAgentAcpCapabilityFromRepo(args);
    if (localCapability !== undefined) {
      return { capability: localCapability, freshness: { confirmed: true } };
    }
    const unconfirmed: MachineFlockFreshness = {
      confirmed: false,
      error: new FlockSyncUnavailableError({
        message: `Machine Flock read used the local daemon replica without remote confirmation (session.acp-capabilities:${args.machineId})`,
        reason: 'local-replica-unconfirmed',
      }),
    };
    const confirmedMiss = await confirmSameReplicaMachineFlockOnMiss(
      args.manager,
      args.workspaceId,
      args.machineId,
      unconfirmed,
      'session.acp-capabilities'
    );
    return {
      capability: confirmedMiss.retried
        ? await readAgentAcpCapabilityFromRepo(args)
        : localCapability,
      freshness: confirmedMiss.freshness,
    };
  }
  const freshness = await syncMachineFlockDocsForRead(
    args.manager,
    args.workspaceId,
    [args.machineId],
    'session.acp-capabilities'
  );
  return {
    capability: await readAgentAcpCapabilityFromRepo(args),
    freshness,
  };
}

export async function readAgentAcpCapability(
  args: AgentAcpCapabilityReadArgs
): Promise<AcpCapabilityCacheEntry | undefined> {
  return (await readAgentAcpCapabilitySnapshot(args)).capability;
}

export function resolveTurnDispatchConfigFromInputConfig(
  inputConfig: SessionTurnInputConfig | undefined,
  agentConfig: Pick<AgentConfigMeta, 'cliType' | 'agentType'>
): ResolvedTurnDispatchConfig | undefined {
  if (
    inputConfig?.cliType !== agentConfig.cliType ||
    inputConfig.agentType !== agentConfig.agentType
  ) {
    return undefined;
  }
  return {
    ...(inputConfig.memory ? { memory: inputConfig.memory } : {}),
    ...(inputConfig.modeId ? { modeId: inputConfig.modeId } : {}),
    ...(inputConfig.modelId ? { modelId: inputConfig.modelId } : {}),
    ...(inputConfig.configOptionValues
      ? { configOptionValues: inputConfig.configOptionValues }
      : {}),
  };
}

/**
 * Last matching user turn that recorded a model, else the last matching turn.
 * A model-less follow-up must not hide an earlier selected model.
 */
export function resolveTurnDispatchDefaultsFromHistory(
  history: readonly Pick<SessionHistoryInput, 'role' | 'inputConfig'>[],
  agent: Pick<AgentConfigMeta, 'cliType' | 'agentType'>
): ResolvedTurnDispatchConfig | undefined {
  let fallback: ResolvedTurnDispatchConfig | undefined;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index];
    if (entry?.role !== 'user') {
      continue;
    }
    const defaults = resolveTurnDispatchConfigFromInputConfig(
      entry.inputConfig as SessionTurnInputConfig | undefined,
      agent
    );
    if (!defaults) {
      continue;
    }
    if (defaults.modelId) {
      return defaults;
    }
    fallback ??= defaults;
  }
  return fallback;
}

async function resolveSessionTurnDispatchDefaults(
  manager: LoroDocumentManager,
  sessionId: SessionId,
  agentConfig: Pick<AgentConfigMeta, 'cliType' | 'agentType'>
): Promise<ResolvedTurnDispatchConfig | undefined> {
  const sessionDoc = await manager.getOrCreateSessionDoc(sessionId);
  const backend = await createSessionBackend(sessionDoc, await sessionDoc.getMetaState());
  return resolveTurnDispatchDefaultsFromHistory(
    await readSessionHistoryMetadata(backend.history),
    agentConfig
  );
}

export function resolveEffectiveSessionChatDispatchConfig(args: {
  dispatchConfig: ResolvedTurnDispatchConfig;
  inheritedDispatchConfig?: ResolvedTurnDispatchConfig;
  target: Pick<SessionMeta, 'cliType' | 'agentType'>;
  capability?: AcpCapabilityCacheEntry;
  freshness?: MachineFlockFreshness;
}): ResolvedTurnDispatchConfig {
  const freshness = args.freshness ?? { confirmed: true };
  const previous = args.inheritedDispatchConfig;
  const explicitModeOption = getTurnSelectorConfigOptionValue(
    args.dispatchConfig.configOptionValues,
    args.capability,
    'mode'
  );
  const explicitModelOption = getTurnSelectorConfigOptionValue(
    args.dispatchConfig.configOptionValues,
    args.capability,
    'model'
  );
  // Inherit run selectors only. The probe's options describe its current
  // model, so they cannot establish that old options are safe to carry across
  // an explicit model switch.
  const inherited = previous
    ? {
        modeId: explicitModeOption ? undefined : previous.modeId,
        modelId: explicitModelOption ? undefined : previous.modelId,
        configOptionValues:
          args.dispatchConfig.modelId && args.dispatchConfig.modelId !== previous.modelId
            ? pickPermissionConfigOptionValues(previous.configOptionValues, args.capability)
            : previous.configOptionValues,
      }
    : undefined;
  const compatible = filterCompatibleInheritedTurnConfig(
    inherited,
    args.capability,
    args.dispatchConfig.modelId ?? explicitModelOption
  );
  const builtinDefault = getBuiltinDefaultModeId(args.target.cliType, args.target.agentType);
  if (!args.capability && compatible && builtinDefault && inherited?.modeId === builtinDefault) {
    compatible.modeId = builtinDefault;
  }
  if (compatible && previous?.memory) compatible.memory = previous.memory;
  warnDroppedInheritedMachineFlockSelections({
    freshness,
    inherited,
    compatible,
    requested: args.dispatchConfig,
    capability: args.capability,
  });
  removeShadowedInheritedSelectors(compatible, args.dispatchConfig, args.capability);
  const effective = withBuiltinDefaultTurnMode(
    mergeTurnDispatchConfig(args.dispatchConfig, compatible, args.capability),
    args.target,
    args.capability
  );
  validateTurnModeAndModel(args.dispatchConfig, args.capability, freshness);
  const targetModelId =
    effective.modelId ??
    getTurnSelectorConfigOptionValue(effective.configOptionValues, args.capability, 'model');
  const validatedIds = validateModelDependentTurnConfigOptionValues(
    args.dispatchConfig.configOptionValues,
    args.capability,
    targetModelId,
    freshness
  );
  validateTurnConfigOptionValues(
    args.dispatchConfig.configOptionValues,
    args.capability && withAcpConfigOptionsForModel(args.capability, targetModelId),
    validatedIds,
    freshness
  );
  return effective;
}

function buildStructuredWaitError(
  outputMode: StructuredSessionOutputMode,
  sessionId: SessionId,
  userTurnId: string,
  error: unknown
): Error {
  const message = formatErrorMessage(error);
  if (outputMode === 'json') {
    return Object.assign(new Error(message), {
      structuredOutputPayload: {
        ok: false,
        sessionId,
        userTurnId,
        error: message,
      },
    });
  }

  const code = error instanceof SessionTurnWaitError ? error.code : 'failed';
  return Object.assign(new Error(message), {
    structuredOutputPayload: {
      type: 'error',
      sessionId,
      userTurnId,
      code,
      error: message,
    },
  });
}

async function removeHistoryEntryById(
  sessionDoc: SessionDocument,
  historyId: string
): Promise<void> {
  const backend = await createSessionBackend(sessionDoc, await sessionDoc.getMetaState());
  await backend.applyHistoryAction({
    kind: 'remove-turn',
    turnId: historyId,
  });
}

export async function updateSessionActivityTimestamps(
  manager: SessionActivityTimestampManager,
  sessionId: SessionId,
  options?: { skipReadReceipt?: boolean; alertUser?: boolean }
): Promise<void> {
  const nowMs = getServerNow();
  const roomId = getSessionRoomId(sessionId);
  const existing = await manager.repo.getDocMeta(roomId);
  if (isLoroRepoDocDeleted(existing)) return;
  const meta = existing?.meta as SessionMeta | undefined;

  const patch = computeActivityWatermarkPatch(meta, nowMs, { alertUser: options?.alertUser });
  if (!options?.skipReadReceipt) {
    const currentLastReadAt =
      typeof meta?.lastReadAt === 'number' && Number.isFinite(meta.lastReadAt)
        ? meta.lastReadAt
        : null;
    if (currentLastReadAt === null || nowMs > currentLastReadAt) {
      patch.lastReadAt = nowMs;
    }
  }
  if (Object.keys(patch).length > 0) {
    await manager.repo.upsertDocMeta(roomId, patch);
  }

  const parentSessionId = meta?.parentSessionId;
  if (!parentSessionId || parentSessionId === sessionId) {
    return;
  }

  const parentRoomId = getSessionRoomId(parentSessionId);
  const parentExisting = await manager.repo.getDocMeta(parentRoomId);
  if (isLoroRepoDocDeleted(parentExisting)) return;
  const parentMeta = parentExisting?.meta as SessionMeta | undefined;
  // Activity only: unread and read receipts stay per tab, so a child's turn
  // neither lights nor clears the main tab's own output.
  const parentPatch = computeActivityWatermarkPatch(parentMeta, nowMs, { alertUser: false });
  if (Object.keys(parentPatch).length > 0) {
    await manager.repo.upsertDocMeta(parentRoomId, parentPatch);
  }
}

export async function updateSessionActivityTimestampsBestEffort(
  manager: SessionActivityTimestampManager,
  sessionId: SessionId,
  logger: Pick<ReturnType<typeof getLogger>, 'warn'> = getLogger('session'),
  options?: { skipReadReceipt?: boolean; alertUser?: boolean }
): Promise<void> {
  try {
    await updateSessionActivityTimestamps(manager, sessionId, options);
  } catch (error) {
    logger.warn(
      `Failed to update session activity timestamps for ${sessionId}: ${formatErrorMessage(error)}`
    );
  }
}

function extractCancelResponse(
  responses: Awaited<ReturnType<typeof dispatchLocalControl>>
): z.infer<typeof SessionCancelResponseSchema> {
  const target = responses.find((response) => response.type === 'session/cancel_response');
  if (!target) {
    throw new Error('Missing session/cancel_response from local CLI daemon.');
  }
  return SessionCancelResponseSchema.parse(target);
}

function extractMachineStatusResponse(
  responses: Awaited<ReturnType<typeof dispatchLocalControl>>
): z.infer<typeof MachineStatusResponseSchema> {
  const target = responses.find((response) => response.type === 'machine/status_response');
  if (!target) {
    throw new Error('Missing machine/status_response from local CLI daemon.');
  }
  return MachineStatusResponseSchema.parse(target);
}

async function ensureLocalRuntimeAvailable(
  machineId: MachineId,
  workspaceId: WorkspaceId
): Promise<void> {
  try {
    extractMachineStatusResponse(
      await dispatchLocalControl({
        type: 'machine/status',
        machineId,
        workspaceId,
      })
    );
  } catch (error) {
    if (error instanceof LocalDaemonAvailabilityError) {
      throw error;
    }
    throw new Error(`Local session runtime is not available: ${formatErrorMessage(error)}`, {
      cause: error,
    });
  }
}

export type CloudMachineWakeMemo = Map<string, Promise<EnsureCloudMachineAwakeForCliResult | null>>;

export type CloudMachineWakeOptions = {
  requesterUserId?: string;
  localProjectId?: string;
  memo?: CloudMachineWakeMemo;
};

function isCloudMachineWakeAuthorizationError(error: unknown): boolean {
  const authPattern = /\b(?:not_authorized|unauthorized)\b/i;
  if (authPattern.test(formatErrorMessage(error))) return true;
  if (typeof error === 'object' && error !== null && 'data' in error) {
    const data = (error as { data?: unknown }).data;
    if (typeof data === 'string' && authPattern.test(data)) return true;
    if (typeof data === 'object' && data !== null) {
      const record = data as { code?: unknown; message?: unknown };
      if (typeof record.code === 'string' && authPattern.test(record.code)) return true;
      if (typeof record.message === 'string' && authPattern.test(record.message)) return true;
    }
  }
  return false;
}

/**
 * Rejects only a target that presence reports definitively offline. Delivery
 * runs through the synced Session document, so no one-shot RPC probe gates it:
 * an unanswered probe during a transport slowdown is not evidence of offline.
 * Resolves to the presence that admitted the target (`online` or `unknown`).
 */
export async function ensureTargetMachineNotOffline(args: {
  auth: AuthContext;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  manager: Pick<LoroDocumentManager, 'getMachinePresenceView'> & {
    repo?: Pick<LoroDocumentManager['repo'], 'getDocMeta'>;
    isEncryptedWorkspace?: () => boolean;
  };
  wakeCloudMachine?: CloudMachineWakeOptions;
}): Promise<MachinePresence> {
  const target = await resolveDaemonTarget({
    auth: args.auth,
    manager: args.manager,
    workspaceId: args.workspaceId,
    machineId: args.machineId,
  });
  if (target.isLocalEnvironment) {
    if (!target.sameReplica) {
      throw new Error('Target machine is unavailable in this workspace');
    }
    return 'online';
  }
  if (args.machineId === args.auth.machineId) {
    if (target.sameReplica) {
      return 'online';
    }
    await ensureLocalRuntimeAvailable(args.machineId, args.workspaceId);
    return 'online';
  }
  const presence = await readMachinePresence(args.manager, args.machineId);
  const wakeOptions = args.wakeCloudMachine;
  if (!wakeOptions || args.manager.isEncryptedWorkspace?.()) {
    if (presence === 'offline') throw new MachineOfflineError({ machineId: args.machineId });
    return presence;
  }
  const machineRecord = await args.manager.repo
    ?.getDocMeta(getMachineRoomId(args.machineId))
    .catch(() => undefined);
  const rawHostType =
    machineRecord?.meta && !isLoroRepoDocDeleted(machineRecord)
      ? (machineRecord.meta as MachineMeta).hostType
      : undefined;
  const runEnsureAwake = (callerObservedOffline: boolean) =>
    ensureCloudMachineAwakeForCliToken({
      cliToken: args.auth.token,
      workspaceId: args.workspaceId,
      lodyMachineId: args.machineId,
      ...(wakeOptions.requesterUserId !== undefined
        ? { requesterUserId: wakeOptions.requesterUserId }
        : {}),
      ...(wakeOptions.localProjectId !== undefined
        ? { localProjectId: wakeOptions.localProjectId }
        : {}),
      callerObservedOffline,
    });
  const callEnsureAwake = (callerObservedOffline: boolean) => {
    const memo = wakeOptions.memo;
    if (!memo) return runEnsureAwake(callerObservedOffline);
    const memoKey = `${args.machineId}\0${wakeOptions.requesterUserId ?? ''}\0${wakeOptions.localProjectId ?? ''}\0${callerObservedOffline ? '1' : '0'}`;
    let pending = memo.get(memoKey);
    if (!pending) {
      const request = runEnsureAwake(callerObservedOffline).catch((error: unknown) => {
        if (memo.get(memoKey) === request) {
          memo.delete(memoKey);
        }
        throw error;
      });
      pending = request;
      memo.set(memoKey, request);
    }
    return pending;
  };
  if (presence === 'offline') {
    if (rawHostType === 'user' || !args.auth.token || !LODY_AUTH_URL) {
      throw new MachineOfflineError({ machineId: args.machineId });
    }
    let wakeResult: EnsureCloudMachineAwakeForCliResult | null;
    try {
      wakeResult = await callEnsureAwake(true);
    } catch (error) {
      if (isCloudMachineWakeAuthorizationError(error)) {
        throw error;
      }
      throw new MachineOfflineError({
        machineId: args.machineId,
        ...(rawHostType === 'cloud'
          ? { detail: `Cloud Machine wake failed: ${formatErrorMessage(error)}` }
          : {}),
      });
    }
    if (wakeResult?.kind === 'cloud_machine' && wakeResult.wakeable) {
      return 'unknown';
    }
    throw new MachineOfflineError({
      machineId: args.machineId,
      ...(wakeResult?.kind === 'cloud_machine'
        ? { detail: `Cloud Machine is not wakeable (${wakeResult.lifecycleState})` }
        : {}),
    });
  }
  if (rawHostType === 'cloud' && args.auth.token && LODY_AUTH_URL) {
    try {
      await callEnsureAwake(false);
    } catch (error) {
      getLogger('session').warn(
        `[session] Best-effort Cloud Machine wake failed for ${args.machineId}: ${formatErrorMessage(error)}`
      );
    }
  }
  return presence;
}

export async function readSessionMachineAccess(args: {
  auth: AuthContext;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  requesterUserId?: string;
  delegatedRequester?: DelegatedSessionRequester;
  localProjectId?: string;
}): Promise<MachineAccessCheckResult> {
  const requester = resolveSessionRequester(
    args.auth,
    args.requesterUserId,
    args.delegatedRequester
  );
  return await readResolvedSessionMachineAccess({
    auth: args.auth,
    workspaceId: args.workspaceId,
    machineId: args.machineId,
    requester,
    ...(args.localProjectId ? { localProjectId: args.localProjectId } : {}),
  });
}

export type MachineAccessReaders = {
  /** Hosted check of both users; `null` while the backend predates it. */
  delegated: typeof canDelegateMachineUseForCliToken;
  /** Access of the CLI token's user: owned, or shared with the team (and project shared). */
  asTokenUser: typeof canRequestMachineForCliToken;
  /** A requester served by the token user's machines; the target must be one of them. */
  asServedRequester: typeof canUseMachineForCliToken;
};

const defaultMachineAccessReaders: MachineAccessReaders = {
  delegated: canDelegateMachineUseForCliToken,
  asTokenUser: canRequestMachineForCliToken,
  asServedRequester: canUseMachineForCliToken,
};

/**
 * A delegated caller acts through the machine it runs on, so the target must
 * be usable by that machine's owner (the token user) and by the human driving
 * the Turn, each on their own: delegation never widens either one's reach.
 *
 * Older backends lack the combined query. Their fallback cannot check a
 * different human on a machine the owner does not own, so it denies that case.
 */
export async function readDelegatedMachineAccess(
  input: {
    token: string;
    tokenUserId: string;
    workspaceId: string;
    machineId: string;
    requesterUserId: string;
    localProjectId?: string;
  },
  readers: MachineAccessReaders = defaultMachineAccessReaders
): Promise<MachineAccessCheckResult> {
  const target = {
    token: input.token,
    workspaceId: input.workspaceId,
    machineId: input.machineId,
    ...(input.localProjectId ? { localProjectId: input.localProjectId } : {}),
  };
  const verdict = await readers.delegated({ ...target, requesterUserId: input.requesterUserId });
  if (verdict) {
    return verdict;
  }
  const owner = await readers.asTokenUser({ ...target, requesterUserId: input.tokenUserId });
  if (!owner.allowed || input.requesterUserId === input.tokenUserId) {
    return owner;
  }
  return await readers.asServedRequester({ ...target, requesterUserId: input.requesterUserId });
}

async function readResolvedSessionMachineAccess(args: {
  auth: AuthContext;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  requester: ResolvedSessionRequester;
  localProjectId?: string;
  manager?: LoroDocumentManager;
}): Promise<MachineAccessCheckResult> {
  const encrypted = await readEncryptedMachineAccess({
    machineId: args.machineId,
    requesterUserId: args.requester.userId,
    ...(args.localProjectId ? { localProjectId: args.localProjectId } : {}),
  });
  if (encrypted) return encrypted;
  const environment = getSessionCommandEnvironment();
  if (environment) {
    if (args.auth !== environment.auth) throw new Error('Session command identity mismatch');
    return environment.checkMachineAccess({
      workspaceId: args.workspaceId,
      machineId: args.machineId,
      requesterUserId: args.requester.userId,
      localProjectId: args.localProjectId,
    });
  }
  const daemonManager = args.manager ?? getDaemonWorkspace()?.manager;
  if (daemonManager) {
    const { nativeOwnerAccess: nativeOwner } = await resolveDaemonTarget({
      auth: args.auth,
      manager: daemonManager,
      workspaceId: args.workspaceId,
      machineId: args.machineId,
      requesterUserId: args.requester.userId,
    });
    if (nativeOwner !== undefined) {
      return nativeOwner ? { allowed: true } : { allowed: false, reason: 'requester_not_member' };
    }
  }
  const target = {
    token: args.auth.token,
    workspaceId: args.workspaceId,
    machineId: args.machineId,
    requesterUserId: args.requester.userId,
    ...(args.localProjectId ? { localProjectId: args.localProjectId } : {}),
  };
  return await readMachineAccessWithBoundedRetry({
    verify: async () =>
      args.requester.isDelegated
        ? await readDelegatedMachineAccess({ ...target, tokenUserId: args.auth.userId })
        : await canRequestMachineForCliToken(target),
    onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
      getLogger('session').warn(
        `Machine access verification unavailable; retrying ` +
          `(attempt=${attempt}/${maxAttempts} delayMs=${delayMs}): ${error}`
      );
    },
  });
}

async function assertMachineAccess(args: {
  auth: AuthContext;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  requester: ResolvedSessionRequester;
  localProjectId?: string;
  manager?: LoroDocumentManager;
}): Promise<void> {
  const access = await readResolvedSessionMachineAccess(args);
  if (!access.allowed) {
    throw new Error(`Machine access denied for ${args.machineId}: ${access.reason}`);
  }
}

// A local flush is sufficient for the bound daemon, never for a remote RPC.
type DispatchHistory = 'resident' | 'synced' | 'pending';

async function dispatchTurnFastPath(args: {
  history: DispatchHistory;
  auth: AuthContext;
  manager: LoroDocumentManager;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  sessionId: SessionId;
  userTurnId: string;
  userId: string;
  timestamp: string;
  inputOrigin: 'human' | 'agent';
  inputConfig: SessionTurnInputConfig | undefined;
}): Promise<boolean> {
  // Recheck the daemon binding after sync in case workspace access changed.
  const { localHost } = await resolveDaemonTarget(args);
  if (localHost) {
    await localHost.dispatchSession(
      args.sessionId,
      args.inputConfig
        ? {
            inputId: args.userTurnId,
            userId: args.userId,
            config: args.inputConfig,
            inputOrigin: args.inputOrigin,
          }
        : undefined
    );
    return true;
  }
  const { auth, machineId, workspaceId, sessionId, userTurnId, userId, inputOrigin, inputConfig } =
    args;
  if (args.history === 'resident' || !inputConfig) return false;
  try {
    let receipt;
    if (args.history === 'synced') {
      receipt = await withMachineRpcClient(args, (client) =>
        client.requestSessionDispatchTurn({
          sessionId,
          userTurnId,
          userId,
          inputOrigin,
          inputConfig,
          timestamp: args.timestamp,
        })
      );
    } else {
      // With no sync confirmation, only the sender's own daemon may recover
      // the committed input. Never give it an alternative copy of the prompt.
      if (
        inputOrigin !== 'human' ||
        auth.machineId !== machineId ||
        auth.userId !== userId ||
        args.manager.isEncryptedWorkspace()
      )
        return false;
      receipt = SessionDispatchTurnResponseSchema.parse(
        await localMachineRpc(
          {
            method: 'session/dispatch-turn',
            workspaceId,
            machineId,
            params: { sessionId, userTurnId, requireHistory: true },
          },
          { timeoutMs: 15_000 }
        )
      );
    }
    return (
      receipt?.accepted === true &&
      receipt.sessionId === args.sessionId &&
      receipt.userTurnId === args.userTurnId &&
      (receipt.disposition === 'accepted' || receipt.disposition === 'duplicate')
    );
  } catch {
    // The synchronized Session document is the durable delivery path.
    return false;
  }
}

/**
 * Write the durable dispatch pointer that tells the daemon a turn is pending.
 * Once this resolves the pointer is committed to the local repo and the daemon
 * may already be executing the turn, so this is the point of no rollback: a
 * later failure must NOT delete the session/turn. Cloud confirmation is a
 * separate, best-effort step — see {@link confirmDispatchSyncedBestEffort}.
 */
async function writeDispatchPointer(args: {
  manager: LoroDocumentManager;
  sessionId: SessionId;
  userTurnId: string;
}): Promise<void> {
  await args.manager.repo.upsertDocMeta(getSessionRoomId(args.sessionId), {
    latestUserMsgId: args.userTurnId,
  } satisfies Partial<SessionMeta>);
}

async function persistDispatchedSessionWrite(args: {
  sameReplica: boolean;
  manager: LoroDocumentManager;
  backend: SessionBackend;
  sessionId: SessionId;
  reason: string;
}): Promise<DispatchHistory> {
  const { manager, backend, reason } = args;
  if (args.sameReplica) {
    await manager.repo.flush?.();
    return 'resident';
  }
  if (await confirmDispatchSyncedBestEffort(args)) return 'synced';

  // Flush the original operations before a local handoff. Retry replication
  // once, without appending a second turn or rolling back the activation.
  const logger = getLogger('session');
  try {
    await backend.flushLocalWrites();
  } catch (error) {
    logger.warn('Local session handoff flush failed: ' + formatErrorMessage(error));
  }
  try {
    if (!manager.isTransportConnected()) return 'pending';
    if (backend.kind === 'loro') {
      await manager.syncRemoteDocOrThrow(getSessionRoomId(args.sessionId), {
        reason: reason + ':retry',
        timeoutMs: 2_000,
        retainLoadedDocs: true,
      });
      return 'synced';
    }
    return (await backend.waitUntilSynced({ timeoutMs: 2_000 })) ? 'synced' : 'pending';
  } catch (error) {
    logger.debug('Session history sync retry deferred: ' + formatErrorMessage(error));
    return 'pending';
  }
}

/**
 * Await confirmation before the one-shot transport closes. Only history
 * authorizes a prompt-bearing RPC. A later metadata timeout cannot undo it.
 * After publication the pointer and Operation own delivery, even on failure.
 */
export async function confirmDispatchSyncedBestEffort(args: {
  manager: Pick<LoroDocumentManager, 'waitUntilMetaSynced'>;
  backend: Pick<SessionBackend, 'waitUntilSynced'>;
  reason: string;
}): Promise<boolean> {
  let synced = false;
  try {
    synced = await args.backend.waitUntilSynced();
    if (synced && (await args.manager.waitUntilMetaSynced({ reason: args.reason + ':meta' })))
      return true;
    getLogger('session').warn(
      'Session dispatch sync deferred (' + args.reason + (synced ? ':meta)' : ':doc)')
    );
  } catch (error) {
    getLogger('session').warn(
      'Session dispatch sync deferred (' + args.reason + '): ' + formatErrorMessage(error)
    );
  }
  return synced;
}

async function listMachineMetasForWorkspace(manager: LoroDocumentManager): Promise<MachineMeta[]> {
  return (await listAliveDocMetas<MachineMeta>(manager, isMachineDocRoomId)).map(
    (entry) => entry.meta
  );
}

function formatMachineCandidates(machines: MachineMeta[]): string {
  return machines
    .map((machine) => `${machine.name} (${machine.id})`)
    .sort((left, right) => left.localeCompare(right))
    .join(', ');
}

function selectUniqueMachineByIdOrName(machines: MachineMeta[], selector: string): MachineMeta {
  const normalizedSelector = normalizeCliValue(selector);
  if (!normalizedSelector) {
    throw new Error('Missing machine selector.');
  }
  try {
    const resolved = resolveMcpMachineSelection(normalizedSelector, machines);
    if (resolved) {
      return resolved;
    }
  } catch {
    throw new Error(
      `Machine selector is ambiguous: ${normalizedSelector}. Use a machine id. Candidates: ${formatMachineCandidates(machines)}`
    );
  }
  const hints = formatDidYouMeanSuffix(
    normalizedSelector,
    machines.map((machine) => ({ id: machine.id, name: machine.name }))
  );
  throw new Error(
    `Machine not found: ${normalizedSelector}. Candidates: ${formatMachineCandidates(machines)}${hints}`
  );
}

export function filterAuthorizedMachineMetas(
  machines: readonly MachineMeta[],
  authorizedMachineIds: ReadonlySet<MachineId>
): MachineMeta[] {
  return machines.filter((machine) => authorizedMachineIds.has(machine.id));
}

export function resolveSessionCommandRequesterUserId(
  auth: Pick<AuthContext, 'userId'>,
  requesterUserId?: string
): string {
  const requested = normalizeCliValue(requesterUserId);
  if (requested !== undefined && requested !== auth.userId) {
    throw new Error('Requester identity must match the authenticated CLI user.');
  }
  return auth.userId;
}

export function resolveSessionRequester(
  auth: Pick<AuthContext, 'userId'>,
  requesterUserId?: string,
  delegatedRequester?: DelegatedSessionRequester
): ResolvedSessionRequester {
  if (!delegatedRequester) {
    return {
      userId: resolveSessionCommandRequesterUserId(auth, requesterUserId),
      isDelegated: false,
    };
  }
  const delegatedUserId = normalizeCliValue(delegatedRequester.userId);
  if (!delegatedUserId) {
    throw new Error('Delegated Session requester must identify a user.');
  }
  const requested = normalizeCliValue(requesterUserId);
  if (requested !== undefined && requested !== delegatedUserId) {
    throw new Error('Requester identity must match the delegated Session requester.');
  }
  return { userId: delegatedUserId, isDelegated: true };
}

export function resolveSessionCreateOwnerUserId(
  requesterUserId: string,
  sessionOwnerUserId?: string
): string {
  return normalizeCliValue(sessionOwnerUserId) ?? requesterUserId;
}

export function selectTargetMachineForCreate(args: {
  authorizedMachines: readonly MachineMeta[];
  authMachineId: MachineId;
  machineSelector?: string;
  defaultMachineId?: MachineId;
  parentMachineId?: MachineId;
}): MachineMeta {
  const machines = [...args.authorizedMachines];
  if (args.parentMachineId) {
    if (args.machineSelector) {
      const explicit = selectUniqueMachineByIdOrName(machines, args.machineSelector);
      if (explicit.id !== args.parentMachineId) {
        throw new Error('Child session target machine must match the parent session machine.');
      }
      return explicit;
    }
    return selectUniqueMachineByIdOrName(machines, args.parentMachineId);
  }
  if (args.machineSelector) {
    return selectUniqueMachineByIdOrName(machines, args.machineSelector);
  }
  const defaultMachineId = normalizeCliValue(args.defaultMachineId) ?? args.authMachineId;
  return selectUniqueMachineByIdOrName(machines, defaultMachineId);
}

async function listAuthorizedMachineMetasForCreate(args: {
  auth: AuthContext;
  workspaceId: WorkspaceId;
  machines: readonly MachineMeta[];
  requester: ResolvedSessionRequester;
}): Promise<MachineMeta[]> {
  const rows = await Promise.all(
    args.machines.map(async (machine) => ({
      machine,
      access: await readResolvedSessionMachineAccess({
        auth: args.auth,
        workspaceId: args.workspaceId,
        machineId: machine.id,
        requester: args.requester,
      }),
    }))
  );
  return filterAuthorizedMachineMetas(
    rows.map((row) => row.machine),
    new Set(rows.filter((row) => row.access.allowed).map((row) => row.machine.id))
  );
}

async function filterAuthorizedLocalProjectsForCreate<
  T extends LocalProjectSelectorCandidate,
>(args: {
  auth: AuthContext;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  localProjects: readonly T[];
  requester: ResolvedSessionRequester;
}): Promise<T[]> {
  const rows = await Promise.all(
    args.localProjects.map(async (project) => ({
      project,
      access: await readResolvedSessionMachineAccess({
        auth: args.auth,
        workspaceId: args.workspaceId,
        machineId: args.machineId,
        requester: args.requester,
        localProjectId: project.id,
      }),
    }))
  );
  return filterAuthorizedLocalProjectCandidates(
    rows.map((row) => row.project),
    new Set(rows.filter((row) => row.access.allowed).map((row) => row.project.id))
  );
}

async function resolveTargetMachineForCreate(args: {
  manager: LoroDocumentManager;
  workspaceId: WorkspaceId;
  auth: AuthContext;
  machineSelector?: string;
  defaultMachineId?: MachineId;
  requester: ResolvedSessionRequester;
  parentSessionId?: SessionId;
}): Promise<MachineMeta> {
  const machines = await listMachineMetasForWorkspace(args.manager);
  if (machines.length === 0) {
    throw new Error('No machines are registered in this workspace.');
  }
  const parent = args.parentSessionId
    ? await resolveSessionMetaOrThrow(args.manager, args.parentSessionId)
    : undefined;
  const effectiveSelector =
    normalizeCliValue(args.machineSelector) ??
    parent?.machineId ??
    normalizeCliValue(args.defaultMachineId) ??
    args.auth.machineId;
  const exactMachine = machines.find((machine) => machine.id === effectiveSelector);
  if (exactMachine && (!parent || exactMachine.id === parent.machineId)) {
    const exactAccess = await readResolvedSessionMachineAccess({
      auth: args.auth,
      workspaceId: args.workspaceId,
      machineId: exactMachine.id,
      requester: args.requester,
    });
    if (exactAccess.allowed) {
      return exactMachine;
    }
  }
  const authorizedMachines = await listAuthorizedMachineMetasForCreate({
    auth: args.auth,
    workspaceId: args.workspaceId,
    machines,
    requester: args.requester,
  });
  if (authorizedMachines.length === 0) {
    throw new Error('No authorized machines are available in this workspace.');
  }
  return selectTargetMachineForCreate({
    authorizedMachines,
    authMachineId: args.auth.machineId,
    machineSelector: args.machineSelector,
    defaultMachineId: args.defaultMachineId,
    ...(parent ? { parentMachineId: parent.machineId } : {}),
  });
}

async function listAgentConfigsForMachine(
  manager: LoroDocumentManager,
  workspaceId: WorkspaceId,
  machineId: MachineId
): Promise<{ configs: AgentConfigMeta[]; freshness: MachineFlockFreshness }> {
  const freshness = await syncMachineFlockDocsForRead(
    manager,
    workspaceId,
    [machineId],
    'session.agent-configs'
  );
  const configs = (await listMergedAgentConfigs(manager.repo, workspaceId, [machineId])).filter(
    (config) => config.machineId === machineId
  );
  configs.sort((left, right) => {
    const nameCompare = left.name.localeCompare(right.name);
    if (nameCompare !== 0) {
      return nameCompare;
    }
    return left.id.localeCompare(right.id);
  });
  return { configs, freshness };
}

export function selectDefaultAgentConfigForCreate(
  configs: AgentConfigMeta[],
  machineId: MachineId,
  currentSession?: SessionMeta
): AgentConfigMeta | undefined {
  if (currentSession?.machineId === machineId && currentSession.agentConfigId !== undefined) {
    const currentConfig = configs.find((config) => config.id === currentSession.agentConfigId);
    if (currentConfig) {
      return currentConfig;
    }
  }
  if (currentSession) {
    const sameKind = configs.filter(
      (config) =>
        config.cliType === currentSession.cliType && config.agentType === currentSession.agentType
    );
    if (sameKind.length === 1) {
      return sameKind[0];
    }
  }
  return configs.length === 1 ? configs[0] : undefined;
}

function sortAgentConfigsForCreate(configs: AgentConfigMeta[]): AgentConfigMeta[] {
  configs.sort((left, right) => {
    const nameCompare = left.name.localeCompare(right.name);
    if (nameCompare !== 0) {
      return nameCompare;
    }
    return left.id.localeCompare(right.id);
  });
  return configs;
}

async function resolveAgentConfigForCreate(args: {
  manager: LoroDocumentManager;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  selector?: string;
  currentSession?: SessionMeta;
}): Promise<AgentConfigMeta> {
  let { configs, freshness } = await listAgentConfigsForMachine(
    args.manager,
    args.workspaceId,
    args.machineId
  );
  const selector =
    normalizeCliValue(args.selector) ?? normalizeCliValue(process.env.LODY_AGENT_CONFIG_ID);
  const matchesConfigSelector = (candidates: readonly AgentConfigMeta[], raw: string): boolean => {
    try {
      return resolveMcpAgentConfigSelection(raw, candidates) !== undefined;
    } catch {
      return true;
    }
  };
  const isSelectorMissing = Boolean(selector) && !matchesConfigSelector(configs, selector!);
  if (configs.length === 0 || isSelectorMissing) {
    const confirmedMiss = await confirmSameReplicaMachineFlockOnMiss(
      args.manager,
      args.workspaceId,
      args.machineId,
      freshness,
      'session.agent-configs'
    );
    freshness = confirmedMiss.freshness;
    if (confirmedMiss.retried) {
      configs = sortAgentConfigsForCreate(
        (
          await listMergedAgentConfigs(args.manager.repo, args.workspaceId, [args.machineId])
        ).filter((config) => config.machineId === args.machineId)
      );
    }
  }
  if (configs.length === 0) {
    assertMachineFlockCacheSufficient(freshness, 'Agent config catalog is unavailable.', {
      kind: 'agent config',
      id: args.selector,
    });
    throw new Error(`No agent config exists on machine ${args.machineId}.`);
  }
  if (selector) {
    if (!matchesConfigSelector(configs, selector)) {
      assertMachineFlockCacheSufficient(
        freshness,
        `Agent config is absent from the local replica: ${selector}.`,
        { kind: 'agent config', id: selector }
      );
    }
    return selectUniqueAgentConfigByIdOrName(configs, selector);
  }
  const defaultConfig = selectDefaultAgentConfigForCreate(
    configs,
    args.machineId,
    args.currentSession
  );
  if (defaultConfig) {
    return defaultConfig;
  }
  throw new AgentConfigAmbiguousError(
    args.machineId,
    configs,
    rankAgentConfigCandidates(
      configs,
      args.machineId,
      await listSessionMetasForWorkspace(args.manager).catch(() => [])
    )
  );
}

/** One ambiguous candidate with what tells it apart from same-named configs. */
export type AgentConfigCandidate = {
  id: string;
  name: string;
  description?: string;
  brand?: string;
  model?: string;
  /** Last message of a Session on this machine where this config produced a reply. */
  lastRanAt?: string;
};

const AGENT_CONFIG_DESCRIPTION_CHARS = 80;

/**
 * Candidates most recently run on the machine first: a Session there whose assistant
 * replied (`lastModel` set) shows the config was launchable, unlike a configured but
 * signed-out one. Unused configs follow in name order.
 */
export function rankAgentConfigCandidates(
  configs: readonly AgentConfigMeta[],
  machineId: MachineId,
  sessions: readonly SessionMeta[]
): AgentConfigCandidate[] {
  const latest = new Map<string, SessionMeta>();
  for (const session of sessions) {
    if (session.machineId !== machineId || !session.agentConfigId || !session.lastModel) continue;
    const known = latest.get(session.agentConfigId);
    if (!known || (session.lastMessageAt ?? 0) > (known.lastMessageAt ?? 0))
      latest.set(session.agentConfigId, session);
  }
  return configs
    .map((config) => {
      const session = latest.get(config.id);
      const description = config.description?.trim();
      const model =
        session?.lastModel?.name ?? session?.lastModel?.modelId ?? config.sessionDefaults?.modelId;
      return {
        ranAt: session?.lastMessageAt ?? 0,
        candidate: {
          id: config.id,
          name: config.name,
          ...(description
            ? {
                description: Array.from(description)
                  .slice(0, AGENT_CONFIG_DESCRIPTION_CHARS)
                  .join(''),
              }
            : {}),
          ...(config.brandId ? { brand: config.brandId } : {}),
          ...(model ? { model } : {}),
          ...(session?.lastMessageAt
            ? { lastRanAt: new Date(session.lastMessageAt).toISOString() }
            : {}),
        },
      };
    })
    .sort((left, right) => right.ranAt - left.ranAt)
    .map(({ candidate }) => candidate);
}

/** Several configs fit and none was chosen; never resolved by guessing. */
export class AgentConfigAmbiguousError extends Error {
  constructor(
    readonly machineId: MachineId,
    configs: AgentConfigMeta[],
    readonly candidates: readonly AgentConfigCandidate[]
  ) {
    super(
      `Multiple agent configs are available on machine ${machineId}; pass --agent-config. Candidates: ${formatAgentConfigCandidates(configs)}`
    );
    this.name = 'AgentConfigAmbiguousError';
  }
}

async function assertGitHubRepoAccess(args: {
  auth: AuthContext;
  workspaceId: WorkspaceId;
  repoFullName: string;
  requesterUserId: string;
}): Promise<WorkspaceGitHubRepository> {
  if (getSessionCommandEnvironment())
    throw new Error('Hosted repository contexts are unavailable; use a registered local project.');
  const repos = await listWorkspaceGitHubRepositoriesForCliToken({
    token: args.auth.token,
    workspaceId: args.workspaceId,
    requesterUserId: args.requesterUserId,
    enabledOnly: true,
  });
  const normalized = args.repoFullName.toLowerCase();
  const matched = repos.find((repo) => repo.fullName.toLowerCase() === normalized);
  if (!matched) {
    throw new Error(`GitHub repository is not available in this workspace: ${args.repoFullName}`);
  }
  return matched;
}

const MAX_GITLAB_PREFLIGHT_PAGES = 5;
const REMOTE_BRANCH_PREFLIGHT_TIMEOUT_MS = 10_000;

/**
 * Shared fail-closed / fail-open remote branch preflight.
 * Definitive verdicts (`false` for `--branch`, `true` for `--new-branch`) reject
 * creation before any Session is written; inconclusive probes (`null` or thrown
 * network/auth errors) fail open and defer enforcement to the target daemon.
 */
async function preflightRemoteSessionBranches(args: {
  kind: 'github' | 'gitlab';
  explicitBranch?: string;
  newBranch?: string;
  probe: (branch: string) => Promise<boolean | null>;
}): Promise<void> {
  const explicitBranch = normalizeCliValue(args.explicitBranch);
  const newBranch = normalizeCliValue(args.newBranch);
  if (!explicitBranch && !newBranch) return;

  const safeProbe = async (branch: string): Promise<boolean | null> => {
    try {
      return await args.probe(branch);
    } catch {
      return null;
    }
  };
  if (explicitBranch && (await safeProbe(explicitBranch)) === false) {
    throw new Error(formatBranchNotFoundError(args.kind, explicitBranch));
  }
  if (newBranch && (await safeProbe(newBranch)) === true) {
    throw new Error(formatBranchAlreadyExistsError(args.kind, newBranch));
  }
}

async function probeGitLabBranchPages(
  branch: string,
  listPage: (
    page: number
  ) => Promise<{ readonly branches: readonly string[]; readonly nextPage?: number } | null>
): Promise<boolean | null> {
  for (let page = 1; page <= MAX_GITLAB_PREFLIGHT_PAGES; page += 1) {
    const result = await listPage(page);
    if (!result) return null;
    if (result.branches.includes(branch)) return true;
    if (!result.nextPage) return false;
  }
  return null;
}

async function probeGitLabBranchOnMachine(args: {
  auth: AuthContext;
  workspaceId: WorkspaceId;
  targetMachineId: MachineId;
  remoteRepo: GitLabRepoRef;
  branch: string;
}): Promise<boolean | null> {
  if (args.targetMachineId === args.auth.machineId) {
    const gitHostService = new GitHostService();
    try {
      return await probeGitLabBranchPages(args.branch, async (page) => {
        const res = await gitHostService.executeControlOperation({
          action: 'list-branches',
          remoteRepo: args.remoteRepo,
          query: args.branch,
          page,
          perPage: 100,
        });
        return res.ok && res.branches ? res.branches : null;
      });
    } catch {
      return null;
    } finally {
      await gitHostService.dispose().catch(() => {});
    }
  }
  if (!args.auth.token) {
    return null;
  }
  try {
    const { createRpcSecretRecipient, encryptRpcSecret } = await import('@lody/loro-streams-rpc');
    return await withMachineRpcClient(
      {
        auth: args.auth,
        workspaceId: args.workspaceId,
        machineId: args.targetMachineId,
      },
      async (client) =>
        await probeGitLabBranchPages(args.branch, async (page) => {
          const requestId = crypto.randomUUID();
          const prepared = await client.requestMachineGitHostControl(
            { action: 'prepare', requestId, rpcSecretVersion: 2 as const },
            15_000
          );
          if (
            !prepared ||
            !('action' in prepared) ||
            prepared.action !== 'prepare' ||
            prepared.machineId !== args.targetMachineId
          ) {
            return null;
          }
          const responseRecipient = await createRpcSecretRecipient();
          try {
            const context = JSON.stringify([
              'machine/git-host-control',
              args.workspaceId,
              args.targetMachineId,
              requestId,
              prepared.runtimeNonce,
            ]);
            const operationEnvelope = await encryptRpcSecret(
              prepared.operationPublicKey,
              JSON.stringify({
                action: 'list-branches',
                remoteRepo: args.remoteRepo,
                query: args.branch,
                page,
                perPage: 100,
              }),
              context,
              MachineGitHostRequestSecretEnvelopeSchema
            );
            const executed = await client.requestMachineGitHostControl(
              {
                action: 'execute',
                requestId,
                runtimeNonce: prepared.runtimeNonce,
                operationEnvelope,
                responseKey: responseRecipient.publicKey,
              },
              15_000
            );
            if (
              !executed ||
              !('action' in executed) ||
              executed.action !== 'execute' ||
              executed.machineId !== args.targetMachineId ||
              executed.requestId !== requestId
            ) {
              return null;
            }
            const decoded = JSON.parse(
              await responseRecipient.decrypt(
                executed.resultEnvelope,
                context,
                MachineGitHostResultSecretEnvelopeSchema
              )
            ) as { result?: unknown };
            const parsed = MachineGitHostControlResultSchema.parse(decoded.result);
            return parsed.ok && parsed.branches ? parsed.branches : null;
          } finally {
            responseRecipient.dispose();
          }
        })
    );
  } catch {
    return null;
  }
}

export async function readLocalProjectGitStateOnMachine(args: {
  auth: AuthContext;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  localProjectId: string;
  localRootPath: string;
  requesterUserId: string;
}): Promise<
  | {
      success: true;
      state: Awaited<ReturnType<typeof localProjectsLegacy.getLocalProjectGitStateAtRootPath>>;
    }
  | { success: false; error: string; message?: string }
> {
  if (args.machineId === args.auth.machineId) {
    try {
      return {
        success: true,
        state: await localProjectsLegacy.getLocalProjectGitStateAtRootPath(args.localRootPath, {
          gitHostInstances: getDefaultGitHostService().listDescriptors(),
        }),
      };
    } catch (error) {
      return { success: false, error: formatErrorMessage(error) };
    }
  }

  const response = await withMachineRpcClient(
    args,
    async (client) =>
      await client.requestLocalProjectGitState({
        localProjectId: args.localProjectId as LocalProjectId,
        requestedByUserId: args.requesterUserId,
        timeoutMs: 30_000,
      })
  );
  if (!response) {
    return {
      success: false,
      error: `Timed out while reading local project git state on ${args.machineId}.`,
    };
  }
  return response;
}

/**
 * Create-time projection of a local project's git state onto the `ProjectRef`
 * fields the daemon and every GitHub surface later read.
 */
type LocalProjectCreateGitContext = {
  branch?: string;
  newBranch?: string;
  githubRepoFullName?: string;
  remoteRepo?: RemoteRepoRef;
};

/**
 * Pure part of local create resolution: branch selection and GitHub identity
 * read off one git-state snapshot.
 *
 * Identity is resolved for direct and worktree local sessions alike, because a
 * Session's repository is a property of the project rather than of the workdir
 * mode; without it `createSessionResult` persists no `repoFullName` and the
 * client hides `Create PR` / `Commit & Push` and skips post-turn PR detection.
 * Origin identifies the repository; authenticated GitHub reads establish access.
 * No product-cloud repository registration is required.
 */
export function resolveLocalProjectCreateGitContext(args: {
  gitState: LocalProjectGitState;
  requestedBranch?: string;
  newBranch?: string;
  useWorktree?: boolean;
}): LocalProjectCreateGitContext {
  const requestedBranch = normalizeCliValue(args.requestedBranch);
  const newBranch = normalizeCliValue(args.newBranch);
  if (!args.gitState.git) {
    if (args.useWorktree === true) {
      throw new Error('Cannot use --worktree with a local project that is not a git repository.');
    }
    if (requestedBranch) {
      throw new Error('Cannot use --branch with a local project that is not a git repository.');
    }
    if (newBranch) {
      throw new Error('Cannot use --new-branch with a local project that is not a git repository.');
    }
    return {};
  }
  if (newBranch) {
    if (!isValidGitBranchName(newBranch)) {
      throw new Error(`Invalid --new-branch name "${newBranch}": must be a valid git branch name.`);
    }
    const localBranches = extractLocalProjectLocalBranchNames(args.gitState.branches);
    if (hasGitBranchRefConflict(newBranch, localBranches)) {
      throw new Error(formatBranchAlreadyExistsError('local', newBranch));
    }
  }
  const githubRepoFullName = normalizeCliValue(args.gitState.githubRepoFullName);
  const remoteRepo = args.gitState.remoteRepo;
  const identity: Pick<LocalProjectCreateGitContext, 'githubRepoFullName' | 'remoteRepo'> = {
    ...(githubRepoFullName ? { githubRepoFullName } : {}),
    ...(remoteRepo ? { remoteRepo } : {}),
  };
  // Keep direct local sessions branchless. The target daemon must use the
  // directory as it exists at dispatch time rather than switching back to a
  // branch observed by this remote preflight.
  if (!requestedBranch && args.useWorktree !== true) {
    return { ...(newBranch ? { newBranch } : {}), ...identity };
  }
  if (args.gitState.branches.length === 0) {
    if (requestedBranch) {
      throw new Error(formatBranchNotFoundError('local', requestedBranch));
    }
    throw new Error('The local project does not have a branch to use as a worktree base.');
  }
  const branch = resolveBaseBranchPreference({
    preferredBranch: requestedBranch,
    baseBranch: args.gitState.currentBranch,
    fallbackBranch: args.gitState.defaultBranch ?? args.gitState.branches[0],
  });
  // Only the remote machine can resolve refs, so map a typed `--branch main`
  // onto one of the selectors it reported instead of demanding an exact match.
  const selected = selectLocalProjectBranchSelector(args.gitState.branches, branch);
  if (!selected) {
    throw new Error(formatBranchNotFoundError('local', branch));
  }
  return { branch: selected, ...(newBranch ? { newBranch } : {}), ...identity };
}

async function resolveLocalProjectCreateGitContextOnMachine(args: {
  auth: AuthContext;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  localProjectId: string;
  localRootPath: string;
  requesterUserId: string;
  requestedBranch?: string;
  newBranch?: string;
  useWorktree?: boolean;
}): Promise<LocalProjectCreateGitContext> {
  const response = await readLocalProjectGitStateOnMachine(args);
  if (!response.success) {
    // Only an explicit branch, new branch, or a worktree base depends on this read;
    // a direct local session must still be creatable when the state cannot be read.
    if (
      normalizeCliValue(args.requestedBranch) ||
      normalizeCliValue(args.newBranch) ||
      args.useWorktree === true
    ) {
      throw new Error(response.message ?? response.error);
    }
    return {};
  }
  return resolveLocalProjectCreateGitContext({
    gitState: response.state,
    ...(args.requestedBranch ? { requestedBranch: args.requestedBranch } : {}),
    ...(args.newBranch ? { newBranch: args.newBranch } : {}),
    ...(args.useWorktree !== undefined ? { useWorktree: args.useWorktree } : {}),
  });
}

async function resolveLocalProjectRefOnMachineOrThrow(
  manager: LoroDocumentManager,
  workspaceId: WorkspaceId,
  auth: AuthContext,
  machineId: MachineId,
  selector: string,
  requester: ResolvedSessionRequester,
  requestedBranch?: string,
  useWorktree?: boolean,
  requestedNewBranch?: string
): Promise<ProjectRef> {
  const normalizedSelector = normalizeCliValue(selector);
  if (!normalizedSelector) {
    throw new Error('Missing local project selector.');
  }
  let freshness = await syncMachineFlockDocsForRead(
    manager,
    workspaceId,
    [machineId],
    'session.local-projects'
  );
  let localProjects = Object.values(
    await readMachineLocalProjects(manager.repo, workspaceId, machineId)
  );
  const matchesProject = (cands: LocalProjectMeta[], raw: string): boolean => {
    try {
      return (
        resolveMcpLocalProjectSelection(raw, cands, selectLocalProjectsBySelector(cands, raw)) !==
        undefined
      );
    } catch {
      return true;
    }
  };
  if (!localProjects.length || !matchesProject(localProjects, normalizedSelector)) {
    const confirmedMiss = await confirmSameReplicaMachineFlockOnMiss(
      manager,
      workspaceId,
      machineId,
      freshness,
      'session.local-projects'
    );
    freshness = confirmedMiss.freshness;
    if (confirmedMiss.retried) {
      localProjects = Object.values(
        await readMachineLocalProjects(manager.repo, workspaceId, machineId)
      );
    }
  }
  if (!localProjects.length) {
    assertMachineFlockCacheSufficient(freshness, 'Local project catalog is unavailable.', {
      kind: 'project',
      id: normalizedSelector,
    });
    throw new Error('No local project is registered on the target machine for this workspace.');
  }
  const authorizedLocalProjects = await filterAuthorizedLocalProjectsForCreate({
    auth,
    workspaceId,
    machineId,
    localProjects,
    requester,
  });
  if (!authorizedLocalProjects.length)
    throw new Error('No authorized local projects are available on the target machine.');
  let project: LocalProjectMeta | undefined;
  try {
    project = resolveMcpLocalProjectSelection(
      normalizedSelector,
      authorizedLocalProjects,
      selectLocalProjectsBySelector(authorizedLocalProjects, normalizedSelector)
    );
  } catch {
    throw new Error(
      `Local project selector is ambiguous on ${machineId}: ${normalizedSelector}. Use a project id instead.`
    );
  }
  if (!project) {
    if (!matchesProject(localProjects, normalizedSelector))
      assertMachineFlockCacheSufficient(
        freshness,
        `Local project is absent from the local replica: ${normalizedSelector}.`,
        { kind: 'project', id: normalizedSelector }
      );
    const hints = formatDidYouMeanSuffix(
      normalizedSelector,
      authorizedLocalProjects.map((e) => ({ id: e.id, name: e.name, rootPath: e.rootPath }))
    );
    throw new Error(
      `Local project not found on ${machineId}: ${normalizedSelector}. Candidates: ${authorizedLocalProjects.map((e) => `${e.name} (${e.id})`).join(', ')}${hints}`
    );
  }
  const { branch, newBranch, githubRepoFullName, remoteRepo } =
    await resolveLocalProjectCreateGitContextOnMachine({
      auth,
      workspaceId,
      machineId,
      localProjectId: project.id,
      localRootPath: project.rootPath,
      requesterUserId: requester.userId,
      requestedBranch,
      newBranch: requestedNewBranch,
      useWorktree,
    });
  const effectiveRemoteRepo = remoteRepo ?? project.remoteRepo;
  const effectiveGitHubRepo =
    githubRepoFullName ??
    project.githubRepoFullName ??
    (effectiveRemoteRepo && isDefaultGitHubRemoteRepo(effectiveRemoteRepo)
      ? effectiveRemoteRepo.repoPath
      : undefined);
  return {
    kind: 'local',
    localProjectId: project.id,
    ...(branch ? { branch } : {}),
    ...(newBranch ? { newBranch } : {}),
    ...(effectiveGitHubRepo ? { githubRepoFullName: effectiveGitHubRepo } : {}),
    ...(effectiveRemoteRepo ? { remoteRepo: effectiveRemoteRepo } : {}),
    ...(useWorktree === true ? { useWorktree: true } : {}),
  };
}

function resolveParentProjectRef(parentSession: SessionMeta): ProjectRef | undefined {
  const project = parentSession.project;
  if (isManagedRemoteProject(project)) {
    return {
      ...project,
      branch: normalizeCliValue(project.branch) ?? parentSession.baseBranch ?? 'main',
    };
  }
  if (project?.kind === 'local') {
    const branch = normalizeCliValue(project.branch) ?? parentSession.baseBranch;
    return branch ? { ...project, branch } : project;
  }
  const repoFullName = normalizeCliValue(parentSession.repoFullName);
  if (!repoFullName) {
    return undefined;
  }
  return {
    kind: 'github',
    repoFullName,
    branch: parentSession.baseBranch ?? 'main',
  };
}

export function resolveCreateCurrentSessionId(
  options: Pick<CreateOptions, 'currentSessionId'>,
  env: NodeJS.ProcessEnv = process.env
): SessionId | undefined {
  return (normalizeCliValue(options.currentSessionId) ?? normalizeCliValue(env.LODY_SESSION_ID)) as
    | SessionId
    | undefined;
}

export function resolveOpenedBySessionRelation(
  currentSession: Pick<SessionMeta, 'id' | 'parentSessionId' | 'bot'> | undefined
): { openedBySessionId?: SessionId; openedByRootSessionId?: SessionId; openedByBotId?: BotId } {
  if (!currentSession) return {};
  const openedByBotId = readSessionBotId(currentSession) ?? undefined;
  return {
    openedBySessionId: currentSession.id,
    ...(currentSession.parentSessionId
      ? { openedByRootSessionId: currentSession.parentSessionId }
      : {}),
    ...(openedByBotId ? { openedByBotId } : {}),
  };
}

export function assertSupportedParentDepth(
  parentSession: Pick<SessionMeta, 'parentSessionId'> | undefined
): void {
  if (parentSession?.parentSessionId) {
    throw new Error(
      `Nested child sessions are not supported. Use the root parent session ${parentSession.parentSessionId}.`
    );
  }
}

function resolveSessionCreateHistoryBackend(args: {
  workspace: WorkspaceSummary;
  manager: LoroDocumentManager;
  targetMachine: MachineMeta;
  requested?: CreateOptions['historyBackend'];
}): NonNullable<SessionMeta['historyBackend']> {
  if (
    (args.requested ?? NEW_SESSION_HISTORY_BACKEND) === 'roost' &&
    (args.workspace.contentMode === 'e2ee' || args.manager.isEncryptedWorkspace()) &&
    !machineSupportsE2eeRoostStreams(args.targetMachine)
  ) {
    if (args.requested === 'roost') {
      throw new Error('Update Lody on the conversation machine to use encrypted Roost history.');
    }
    return 'loro';
  }
  return resolveNewSessionHistoryBackend(args.targetMachine, {
    requested: args.requested,
    preferred: NEW_SESSION_HISTORY_BACKEND,
  });
}

export type CreateProjectSelection =
  | {
      readonly kind: 'github';
      readonly repoFullName: string;
      /** Explicitly requested base branch; omitted means use the repository default branch. */
      readonly branch?: string;
      readonly newBranch?: string;
    }
  | {
      readonly kind: 'gitlab';
      readonly remoteRepo: GitLabRepoRef;
      /** Explicitly requested base branch; omitted means use the repository default branch. */
      readonly branch?: string;
      readonly newBranch?: string;
    }
  | {
      readonly kind: 'local';
      readonly selector: string;
      readonly branch?: string;
      readonly newBranch?: string;
      readonly worktree: boolean;
    };

/**
 * Pure validation and normalization of CLI/MCP project-target flags into a
 * mutually exclusive selection. Runs before async catalog/wake I/O so invalid
 * flags never wake a sleeping Cloud Machine.
 */
export function parseCreateProjectSelection(
  options: Pick<
    CreateOptions,
    'repo' | 'gitlabRepo' | 'gitlabBaseUrl' | 'localProject' | 'worktree' | 'branch' | 'newBranch'
  >,
  context: { readonly hasParent: boolean }
): CreateProjectSelection | undefined {
  const normalizedRepo = normalizeCliValue(options.repo);
  const normalizedGitLabRepo = normalizeCliValue(options.gitlabRepo);
  const normalizedGitLabBaseUrl = normalizeCliValue(options.gitlabBaseUrl);
  const normalizedLocalProject = normalizeCliValue(options.localProject);
  const requestedBranch = normalizeCliValue(options.branch);
  const requestedNewBranch = normalizeCliValue(options.newBranch);

  if (
    context.hasParent &&
    (normalizedRepo ||
      normalizedGitLabRepo ||
      normalizedGitLabBaseUrl ||
      normalizedLocalProject ||
      options.worktree ||
      requestedBranch ||
      requestedNewBranch)
  ) {
    throw new Error(
      '--parent cannot be used with --repo, --gitlab-repo, --gitlab-base-url, --local-project, --worktree, --branch, or --new-branch.'
    );
  }

  const projectTargetCount =
    Number(Boolean(normalizedRepo)) +
    Number(Boolean(normalizedGitLabRepo)) +
    Number(Boolean(normalizedLocalProject));
  if (projectTargetCount > 1) {
    throw new Error('Pass at most one of --repo, --gitlab-repo, or --local-project.');
  }
  if (normalizedGitLabBaseUrl && !normalizedGitLabRepo) {
    throw new Error('Pass --gitlab-base-url together with --gitlab-repo.');
  }
  if (options.worktree === true && !normalizedLocalProject) {
    throw new Error(
      'Pass --worktree together with --local-project (--repo and --gitlab-repo always use an isolated worktree).'
    );
  }
  if (requestedBranch && !normalizedRepo && !normalizedGitLabRepo && !normalizedLocalProject) {
    throw new Error('Pass --branch together with --repo, --gitlab-repo, or --local-project.');
  }
  if (requestedNewBranch && !normalizedRepo && !normalizedGitLabRepo && !normalizedLocalProject) {
    throw new Error('Pass --new-branch together with --repo, --gitlab-repo, or --local-project.');
  }
  if (requestedNewBranch && !isValidGitBranchName(requestedNewBranch)) {
    throw new Error(
      `Invalid --new-branch name "${requestedNewBranch}": must be a valid git branch name.`
    );
  }

  if (normalizedLocalProject) {
    if (
      requestedBranch &&
      (requestedBranch.startsWith('-') || /[\x00-\x1f\x7f]/.test(requestedBranch))
    ) {
      throw new Error(
        `Invalid --branch name "${requestedBranch}": must be a valid git branch name or selector.`
      );
    }
    return {
      kind: 'local',
      selector: normalizedLocalProject,
      ...(requestedBranch ? { branch: requestedBranch } : {}),
      ...(requestedNewBranch ? { newBranch: requestedNewBranch } : {}),
      worktree: options.worktree === true,
    };
  }

  if (!normalizedRepo && !normalizedGitLabRepo) {
    return undefined;
  }

  if (requestedBranch && !isValidGitBranchName(requestedBranch)) {
    throw new Error(`Invalid --branch name "${requestedBranch}": must be a valid git branch name.`);
  }

  if (normalizedRepo) {
    return {
      kind: 'github',
      repoFullName: normalizedRepo,
      ...(requestedBranch ? { branch: requestedBranch } : {}),
      ...(requestedNewBranch ? { newBranch: requestedNewBranch } : {}),
    };
  }

  const remoteRepo = normalizeRemoteRepoRef({
    provider: 'gitlab',
    baseUrl: normalizedGitLabBaseUrl ?? DEFAULT_GITLAB_BASE_URL,
    repoPath: normalizedGitLabRepo!,
  });
  if (!remoteRepo || remoteRepo.provider !== 'gitlab') {
    throw new Error(
      'Invalid GitLab repository reference: expected a valid repo path (e.g. group/repo) and http(s) baseUrl.'
    );
  }
  return {
    kind: 'gitlab',
    remoteRepo,
    ...(requestedBranch ? { branch: requestedBranch } : {}),
    ...(requestedNewBranch ? { newBranch: requestedNewBranch } : {}),
  };
}

async function resolveCreateContext(args: {
  auth: AuthContext;
  workspace: WorkspaceSummary;
  manager: LoroDocumentManager;
  options: CreateOptions;
  requester: ResolvedSessionRequester;
  skipMachineAvailabilityCheck?: boolean;
}): Promise<ResolvedCreateContext> {
  const workspaceId = args.workspace.id as WorkspaceId;
  const agentSelector = resolveCreateAgentSelector(args.options);
  const requesterUserId = args.requester.userId;
  const parentSelector = normalizeCliValue(args.options.parent);
  const currentSessionId = resolveCreateCurrentSessionId(args.options);
  if (parentSelector && args.options.useCurrentSessionAsParent === true) {
    throw new Error('Pass either --parent or --use-current-session-as-parent, not both.');
  }
  const parentSessionId = (parentSelector ??
    (args.options.useCurrentSessionAsParent === true ? currentSessionId : undefined)) as
    | SessionId
    | undefined;
  if (args.options.useCurrentSessionAsParent === true && !parentSessionId) {
    throw new Error('No current session is available for --use-current-session-as-parent.');
  }

  const projectSelection = parseCreateProjectSelection(args.options, {
    hasParent: Boolean(parentSessionId),
  });

  const currentSession = currentSessionId
    ? await resolveSessionMetaOrThrow(args.manager, currentSessionId)
    : undefined;
  const parentSession = parentSessionId
    ? await resolveSessionMetaOrThrow(args.manager, parentSessionId)
    : undefined;
  assertSupportedParentDepth(parentSession);

  const targetMachine = await resolveTargetMachineForCreate({
    manager: args.manager,
    workspaceId,
    auth: args.auth,
    machineSelector: args.options.machine,
    defaultMachineId: args.options.defaultMachineId,
    requester: args.requester,
    parentSessionId,
  });
  await assertMachineAccess({
    auth: args.auth,
    workspaceId,
    machineId: targetMachine.id,
    requester: args.requester,
  });
  if (
    args.skipMachineAvailabilityCheck !== true &&
    args.options.cloudMachineWakeSatisfied !== true
  ) {
    const wakeLocalProjectId =
      parentSession?.project?.kind === 'local'
        ? parentSession.project.localProjectId
        : projectSelection?.kind === 'local'
          ? projectSelection.selector
          : undefined;
    await ensureTargetMachineNotOffline({
      auth: args.auth,
      workspaceId,
      machineId: targetMachine.id,
      manager: args.manager,
      wakeCloudMachine: {
        requesterUserId,
        ...(wakeLocalProjectId ? { localProjectId: wakeLocalProjectId } : {}),
      },
    });
  }
  const agentConfig = await resolveAgentConfigForCreate({
    manager: args.manager,
    workspaceId,
    machineId: targetMachine.id,
    selector: agentSelector,
    currentSession,
  });

  const assertGitLabControlSupport = () => {
    if (!machineSupportsGitHostControl(targetMachine, GIT_HOST_CONTROL_MR_PROTOCOL_VERSION)) {
      throw new Error(
        `Target machine ${targetMachine.id} does not support managed GitLab worktrees (update Lody on that machine).`
      );
    }
  };

  let project: ProjectRef | undefined;
  if (parentSession) {
    project = resolveParentProjectRef(parentSession);
    const parentRepoFullName = project?.kind === 'github' ? project.repoFullName : undefined;
    if (parentRepoFullName) {
      await assertGitHubRepoAccess({
        auth: args.auth,
        workspaceId,
        repoFullName: parentRepoFullName,
        requesterUserId,
      });
    }
  } else if (projectSelection) {
    switch (projectSelection.kind) {
      case 'github': {
        const matchedRepo = await assertGitHubRepoAccess({
          auth: args.auth,
          workspaceId,
          repoFullName: projectSelection.repoFullName,
          requesterUserId,
        });
        if (projectSelection.branch || projectSelection.newBranch) {
          let token: string | null = null;
          try {
            token = await getWorkspaceGitHubAccessTokenForCliToken({
              token: args.auth.token,
              workspaceId,
              repoFullName: matchedRepo.fullName,
            });
          } catch {
            token = null;
          }
          if (token || !matchedRepo.private) {
            await preflightRemoteSessionBranches({
              kind: 'github',
              explicitBranch: projectSelection.branch,
              newBranch: projectSelection.newBranch,
              probe: (branch) =>
                githubBranchExists(token ?? '', matchedRepo.fullName, branch, {
                  signal: AbortSignal.timeout(REMOTE_BRANCH_PREFLIGHT_TIMEOUT_MS),
                }),
            });
          }
        }
        const baseBranch =
          projectSelection.branch ??
          normalizeCliValue(matchedRepo.defaultBranch ?? undefined) ??
          'main';
        project = {
          kind: 'github',
          repoFullName: matchedRepo.fullName,
          branch: baseBranch,
          ...(projectSelection.newBranch ? { newBranch: projectSelection.newBranch } : {}),
        };
        break;
      }
      case 'gitlab':
        assertGitLabControlSupport();
        await preflightRemoteSessionBranches({
          kind: 'gitlab',
          explicitBranch: projectSelection.branch,
          newBranch: projectSelection.newBranch,
          probe: (branch) =>
            probeGitLabBranchOnMachine({
              auth: args.auth,
              workspaceId,
              targetMachineId: targetMachine.id,
              remoteRepo: projectSelection.remoteRepo,
              branch,
            }),
        });
        project = {
          kind: 'gitlab',
          remoteRepo: projectSelection.remoteRepo,
          branch: projectSelection.branch ?? 'main',
          ...(projectSelection.newBranch ? { newBranch: projectSelection.newBranch } : {}),
        };
        break;
      case 'local':
        project = await resolveLocalProjectRefOnMachineOrThrow(
          args.manager,
          workspaceId,
          args.auth,
          targetMachine.id,
          projectSelection.selector,
          args.requester,
          projectSelection.branch,
          projectSelection.worktree,
          projectSelection.newBranch
        );
        break;
      default: {
        const _exhaustive: never = projectSelection;
        throw new Error(`Unsupported create project selection: ${String(_exhaustive)}`);
      }
    }
  }

  if (project?.kind === 'gitlab') {
    assertGitLabControlSupport();
  }

  await assertMachineAccess({
    auth: args.auth,
    workspaceId,
    machineId: targetMachine.id,
    requester: args.requester,
    localProjectId: project?.kind === 'local' ? project.localProjectId : undefined,
  });

  return {
    targetMachine,
    agentConfig,
    ...(project ? { project } : {}),
    ...(parentSessionId ? { parentSessionId } : {}),
    ...resolveOpenedBySessionRelation(currentSession),
  };
}

/** Validate every create selector and access rule without writing a Session or Turn. */
export async function validateSessionCreateOptions(args: {
  auth: AuthContext;
  workspace: WorkspaceSummary;
  manager: LoroDocumentManager;
  options: CreateOptions;
  /**
   * Durable orchestration callers may validate selectors before accepting the
   * Operation and defer the fallible availability probe to materialization.
   */
  skipMachineAvailabilityCheck?: boolean;
  /**
   * Validated against the resolved target agent's ACP capabilities so an
   * unsupported model/effort/fast/plan selection is rejected BEFORE a durable
   * Operation is accepted, instead of failing after the target ids are fixed.
   */
  dispatchConfig?: ResolvedTurnDispatchConfig;
  onResolvedTargets?: (targets: {
    machineId: MachineId;
    agentConfigId: AgentConfigMeta['id'];
    localProjectId?: LocalProjectId;
  }) => void;
}): Promise<ResolvedTurnDispatchConfig> {
  const requester = resolveSessionRequester(
    args.auth,
    args.options.requesterUserId,
    args.options.delegatedRequester
  );
  const resolved = await resolveCreateContext({ ...args, requester });
  args.onResolvedTargets?.({
    machineId: resolved.targetMachine.id,
    agentConfigId: resolved.agentConfig.id,
    ...(resolved.project?.kind === 'local'
      ? { localProjectId: resolved.project.localProjectId }
      : {}),
  });
  return await resolveEffectiveSessionCreateDispatchConfig({
    manager: args.manager,
    workspaceId: args.workspace.id as WorkspaceId,
    agentConfig: resolved.agentConfig,
    project: resolved.project,
    openedBySessionId: resolved.openedBySessionId,
    dispatchConfig: args.dispatchConfig ?? resolveTurnDispatchConfig({}),
    ...(args.options.agentRoleId ? { agentRoleId: args.options.agentRoleId } : {}),
  });
}

export async function resolveEffectiveSessionCreateDispatchConfig(args: {
  manager: LoroDocumentManager;
  workspaceId: WorkspaceId;
  agentConfig: AgentConfigMeta;
  project?: ProjectRef;
  openedBySessionId?: SessionId;
  dispatchConfig: ResolvedTurnDispatchConfig;
  localOnly?: boolean;
  /** Matching immutable Turn evidence, checked against frozen inherited provenance. */
  authoredInheritedModel?: { modelId: string | undefined };
  /** Present when creating from an Agent Role; reconciles absent model option keys. */
  agentRoleId?: string;
}): Promise<ResolvedTurnDispatchConfig> {
  const {
    frozenInheritedInputConfig,
    builtinDefaultModeId,
    inheritedBuiltinDefaultModeId,
    inheritedDispatchConfig: frozenInheritedConfig,
    ...dispatchConfig
  } = args.dispatchConfig;
  const frozenInherited = readFrozenInheritedTurnConfig(args.dispatchConfig, args.agentConfig);
  if (frozenInherited?.modeId !== undefined) delete dispatchConfig.modeId;
  if (frozenInherited?.modelId !== undefined) delete dispatchConfig.modelId;
  if (frozenInherited?.configOptionValues !== undefined) delete dispatchConfig.configOptionValues;
  const builtinDefault = getBuiltinDefaultModeId(
    args.agentConfig.cliType,
    args.agentConfig.agentType
  );
  const frozenBuiltinDefault = Boolean(
    builtinDefault &&
    inheritedBuiltinDefaultModeId === undefined &&
    builtinDefaultModeId === builtinDefault &&
    dispatchConfig.modeId === builtinDefault
  );
  // This was a fallback, not a user selection. Re-derive it from the capability
  // available during materialization so a newly advertised catalog can omit it.
  // Keep explicit modes and all other selections on their normal validation path.
  if (frozenBuiltinDefault) delete dispatchConfig.modeId;
  const mcpServerIds =
    dispatchConfig.mcpServerIds !== undefined
      ? [...dispatchConfig.mcpServerIds]
      : await (async () => {
          if (!args.localOnly) {
            if (
              getDaemonWorkspace()?.manager === args.manager ||
              args.manager.hasWorkspaceCatalogReader?.()
            ) {
              await waitForMcpDefaultCatalog(args.manager, args.workspaceId);
            } else {
              await syncMcpCatalog(args.manager, args.workspaceId);
            }
          }
          return readProjectDefaultMcpIds(
            args.manager.repo,
            args.workspaceId,
            args.project,
            args.agentConfig.machineId
          );
        })();
  if (dispatchConfig.memory) {
    const machine = (await listMachineMetasForWorkspace(args.manager)).find(
      (entry) => entry.id === args.agentConfig.machineId
    );
    if (!machineSupportsMemoryProviders(machine))
      throw new Error('Update the target machine to use memory providers.');
  }
  const inheritedDispatchConfig =
    frozenInheritedConfig !== undefined || inheritedBuiltinDefaultModeId !== undefined
      ? frozenInherited
      : frozenInheritedInputConfig !== undefined
        ? resolveTurnDispatchConfigFromInputConfig(frozenInheritedInputConfig, args.agentConfig)
        : dispatchConfig.inheritSessionDefaults !== false && args.openedBySessionId
          ? await resolveSessionTurnDispatchDefaults(
              args.manager,
              args.openedBySessionId,
              args.agentConfig
            )
          : undefined;
  // Builtin Role/MCP creates often have no modeId. Read capabilities before
  // accepting so withBuiltinDefaultTurnMode cannot freeze an unoffered mode.
  const mayApplyBuiltinDefault =
    Boolean(getBuiltinDefaultModeId(args.agentConfig.cliType, args.agentConfig.agentType)) &&
    dispatchConfig.modeId === undefined &&
    typeof dispatchConfig.configOptionValues?.mode !== 'string' &&
    inheritedDispatchConfig?.modeId === undefined &&
    typeof inheritedDispatchConfig?.configOptionValues?.mode !== 'string';
  const needsCapability =
    mayApplyBuiltinDefault ||
    dispatchConfig.modeId !== undefined ||
    dispatchConfig.modelId !== undefined ||
    dispatchConfig.configOptionValues !== undefined ||
    hasAgentRunConfigSelection(dispatchConfig.runConfig) ||
    inheritedDispatchConfig?.modeId !== undefined ||
    inheritedDispatchConfig?.modelId !== undefined ||
    inheritedDispatchConfig?.configOptionValues !== undefined;
  const { capability, freshness } = needsCapability
    ? await readAgentAcpCapabilitySnapshot({
        manager: args.manager,
        workspaceId: args.workspaceId,
        machineId: args.agentConfig.machineId,
        agentConfigId: args.agentConfig.id,
        runtimeOverrides: args.agentConfig.runtimeOverrides,
        localOnly: args.localOnly,
      })
    : { capability: undefined, freshness: { confirmed: true as const } };
  if (args.agentRoleId && capability) {
    const reconciledRole = reconcileAgentRoleRunConfig(dispatchConfig, capability);
    if (
      reconciledRole.configOptionValues &&
      Object.keys(reconciledRole.configOptionValues).length > 0
    ) {
      dispatchConfig.configOptionValues = reconciledRole.configOptionValues;
    } else {
      delete dispatchConfig.configOptionValues;
    }
  }
  const compatibleDefaults = filterCompatibleInheritedTurnConfig(
    inheritedDispatchConfig,
    capability
  );
  // Semantic controls create an explicit option map, replacing inherited raw
  // options. Only a scalar inherited model survives that replacement.
  const inheritedModelId = args.authoredInheritedModel
    ? args.authoredInheritedModel.modelId
    : compatibleDefaults?.modelId;
  const requested = applyAgentRunConfigSelection(
    dispatchConfig,
    capability,
    freshness,
    inheritedModelId
  );
  validateTurnModeAndModel(requested.config, capability, freshness, {
    skipModelValidation: Boolean(args.agentRoleId),
  });
  const requestedModelId =
    requested.config.modelId ??
    getTurnSelectorConfigOptionValue(requested.config.configOptionValues, capability, 'model');
  const inherited = filterCompatibleInheritedTurnConfig(
    inheritedDispatchConfig,
    capability,
    requestedModelId
  );
  if (inherited && args.authoredInheritedModel) {
    // The target model is already part of this fixed Turn's identity. Validate
    // explicit model-dependent controls against it, not a newly filtered default.
    inherited.modelId = args.authoredInheritedModel.modelId;
  }
  if (
    !capability &&
    inherited &&
    builtinDefault &&
    inheritedDispatchConfig?.modeId === builtinDefault
  ) {
    inherited.modeId = builtinDefault;
  }
  warnDroppedInheritedMachineFlockSelections({
    freshness,
    inherited: inheritedDispatchConfig,
    compatible: inherited,
    requested: requested.config,
    capability,
  });
  removeShadowedInheritedSelectors(inherited, requested.config, capability);
  const merged = mergeTurnDispatchConfig(requested.config, inherited, capability);
  const effective = withBuiltinDefaultTurnMode(merged, args.agentConfig, capability);
  const derivedBuiltinDefault =
    effective.modeId === builtinDefault &&
    merged.modeId === undefined &&
    getTurnSelectorConfigOptionValue(merged.configOptionValues, capability, 'mode') === undefined;
  const targetModelId =
    effective.modelId ??
    getTurnSelectorConfigOptionValue(effective.configOptionValues, capability, 'model');
  const validatedConfigIds = new Set([
    ...requested.validatedConfigIds,
    ...validateModelDependentTurnConfigOptionValues(
      requested.config.configOptionValues,
      capability,
      targetModelId,
      freshness
    ),
  ]);
  validateTurnConfigOptionValues(
    requested.config.configOptionValues,
    capability && withAcpConfigOptionsForModel(capability, targetModelId),
    validatedConfigIds,
    freshness,
    { skipModelValidation: Boolean(args.agentRoleId) }
  );
  const inheritedSnapshot = {
    ...(requested.config.modeId === undefined && inherited?.modeId !== undefined
      ? { modeId: inherited.modeId }
      : {}),
    ...(requested.config.modelId === undefined && inherited?.modelId !== undefined
      ? { modelId: inherited.modelId }
      : {}),
    ...(requested.config.configOptionValues === undefined &&
    inherited?.configOptionValues !== undefined
      ? { configOptionValues: inherited.configOptionValues }
      : {}),
  };
  return {
    ...effective,
    ...(derivedBuiltinDefault && builtinDefault ? { builtinDefaultModeId: builtinDefault } : {}),
    ...(Object.keys(inheritedSnapshot).length
      ? { inheritedDispatchConfig: inheritedSnapshot }
      : {}),
    mcpServerIds,
    inheritSessionDefaults: false,
  };
}

export function buildSessionArchiveMetaPatch(): Partial<SessionMeta> {
  return {
    isArchived: true,
    status: SessionStatusFactory.idle(),
  };
}

export function buildSessionRestoreMetaPatch(): Partial<SessionMeta> {
  return {
    isArchived: false,
  };
}

async function planNewTopLevelSessionOrderKey(
  manager: LoroDocumentManager,
  meta: Pick<SessionMeta, 'id' | 'parentSessionId' | 'parentConversationId' | 'openedBySessionId'>
): Promise<string | undefined> {
  if (meta.parentSessionId || resolveLogicalParentRowId(meta) !== undefined) {
    return undefined;
  }
  const existingMetas = await listSessionMetasForWorkspace(manager);
  const existing = existingMetas.find((entry) => entry.id === meta.id);
  if (existing) {
    return existing.orderKey;
  }
  const nowMs = getServerNow();
  const write = planStatusViewCommand(
    {
      sessions: [],
      sections: [],
      sectionsLoaded: false,
      canManageSections: true,
      nowMs,
      related: statusViewSessionsFromMetas(existingMetas),
    },
    { type: 'newSessionOrder', sessionId: meta.id },
    { nowMs, randomByte: () => randomBytes(1)[0]! }
  )[0];
  return write?.type === 'session' ? write.patch.orderKey : undefined;
}

/** Resolve once, then persist this JSON before retryable Session materialization. */
function resolveCreatePlacement(options: CreateOptions): SessionCreatePlacement | undefined {
  if (!options.standalone) return options.conversationPlacement;
  if (normalizeCliValue(options.parent) || options.useCurrentSessionAsParent === true) {
    throw new Error(
      'Pass --standalone without --parent or --use-current-session-as-parent: those open a Tab.'
    );
  }
  return { kind: 'standalone' };
}

export async function prepareSessionInput(
  auth: AuthContext,
  workspace: WorkspaceSummary,
  manager: LoroDocumentManager,
  prompt: string,
  options: CreateOptions,
  dispatchConfig: ResolvedTurnDispatchConfig,
  ownerTarget?: Pick<ResolvedCreateContext, 'targetMachine' | 'agentConfig' | 'project'>
): Promise<PreparedSessionInput> {
  const envOverrides = parseEnvAssignments(options.env);
  if (Object.keys(envOverrides).length > 0) {
    throw new Error(
      'Per-session --env overrides are no longer persisted. Configure environment variables on the agent config instead.'
    );
  }
  const conversationPlacement = resolveCreatePlacement(options);
  await ensureSessionCreateWorkspaceMetaFresh({
    manager,
    workspaceId: workspace.id as WorkspaceId,
    prewriteSatisfied: options.workspaceMetaPrewriteSatisfied === true,
  });
  if (!options.bypassSessionQuota) {
    await assertSessionCreateQuota({
      workspace,
      manager,
      sessionId: options.sessionId,
    });
  }
  const requester = resolveSessionRequester(
    auth,
    options.requesterUserId,
    options.delegatedRequester
  );
  const requesterUserId = requester.userId;
  const author = resolveSessionInputAuthor(requesterUserId, options.delegatedRequester);
  const sessionOwnerUserId = resolveSessionCreateOwnerUserId(
    requesterUserId,
    options.sessionOwnerUserId
  );
  if (
    ownerTarget &&
    (ownerTarget.targetMachine.id !== auth.machineId ||
      ownerTarget.targetMachine.ownerUserId !== auth.userId ||
      ownerTarget.agentConfig.machineId !== auth.machineId)
  ) {
    throw new Error('Host-owned Session target does not belong to the authenticated local owner');
  }
  const resolved: ResolvedCreateContext =
    ownerTarget ?? (await resolveCreateContext({ auth, workspace, manager, options, requester }));
  const {
    targetMachine,
    agentConfig,
    project,
    parentSessionId,
    openedBySessionId,
    openedByRootSessionId,
    openedByBotId,
  } = resolved;
  const authoredDispatchOverrides: Pick<
    ResolvedTurnDispatchConfig,
    'modeId' | 'modelId' | 'configOptionValues'
  > = {};
  const builtinDefault = getBuiltinDefaultModeId(agentConfig.cliType, agentConfig.agentType);
  const frozenInherited = readFrozenInheritedTurnConfig(dispatchConfig, agentConfig);
  const inferredBuiltin = Boolean(
    builtinDefault &&
    dispatchConfig.builtinDefaultModeId === builtinDefault &&
    dispatchConfig.modeId === builtinDefault &&
    !frozenInherited?.modeId
  );
  if (options.sessionId && options.userTurnId && (inferredBuiltin || frozenInherited)) {
    const existing = await manager.repo.getDocMeta(getSessionRoomId(options.sessionId));
    const existingMeta = existing?.meta as SessionMeta | undefined;
    if (
      existing &&
      existingMeta &&
      !isLoroRepoDocDeleted(existing) &&
      existingMeta.id === options.sessionId &&
      existingMeta.machineId === targetMachine.id &&
      existingMeta.userId === sessionOwnerUserId &&
      existingMeta.agentConfigId === agentConfig.id
    ) {
      const sessionDoc = await manager.getOrCreateSessionDoc(options.sessionId);
      const backend = await createSessionBackend(sessionDoc, existingMeta);
      const read = await backend.readTurn(options.userTurnId);
      const prior = read.state === 'ready' && read.turn.role === 'user' ? read.turn : undefined;
      const authored = normalizeSessionTurnInputConfig(prior?.inputConfig);
      if (prior) {
        // Once authored, fallback filtering must not change the fixed Turn. Only
        // preserve selections reachable from the frozen provenance; the complete
        // prepared-input identity check still rejects unrelated config changes.
        const inheritedMode = frozenInherited?.modeId;
        const allowMode =
          inferredBuiltin ||
          inheritedMode !== undefined ||
          (dispatchConfig.modeId === undefined &&
            frozenInherited?.configOptionValues !== undefined);
        if (
          allowMode &&
          (authored?.modeId === undefined ||
            authored.modeId === inheritedMode ||
            authored.modeId === builtinDefault)
        ) {
          authoredDispatchOverrides.modeId = authored?.modeId;
        }
        if (
          frozenInherited?.modelId !== undefined &&
          (authored?.modelId === undefined || authored.modelId === frozenInherited.modelId)
        ) {
          authoredDispatchOverrides.modelId = authored?.modelId;
        }
        const inheritedOptions = frozenInherited?.configOptionValues;
        if (
          inheritedOptions !== undefined &&
          Object.entries(authored?.configOptionValues ?? {}).every(
            ([id, value]) => Object.hasOwn(inheritedOptions, id) && inheritedOptions[id] === value
          )
        ) {
          authoredDispatchOverrides.configOptionValues = authored?.configOptionValues;
        }
      }
    }
  }

  const effectiveDispatchConfig = await resolveEffectiveSessionCreateDispatchConfig({
    manager,
    workspaceId: workspace.id as WorkspaceId,
    agentConfig,
    project,
    ...(openedBySessionId ? { openedBySessionId } : {}),
    dispatchConfig,
    localOnly: ownerTarget !== undefined,
    ...(Object.hasOwn(authoredDispatchOverrides, 'modelId')
      ? { authoredInheritedModel: { modelId: authoredDispatchOverrides.modelId } }
      : {}),
    ...(options.agentRoleId ? { agentRoleId: options.agentRoleId } : {}),
  });
  Object.assign(effectiveDispatchConfig, authoredDispatchOverrides);

  const sessionId = options.sessionId ?? (uuidV4() as SessionId);
  const attachments =
    options.inputAttachments ??
    (await prepareSessionInputAttachments({
      paths: options.attach ?? [],
      cwd: process.cwd(),
      workspaceId: workspace.id as WorkspaceId,
      sessionId,
      sourceMachineId: auth.machineId,
      targetMachineId: targetMachine.id,
      ...(options.attach?.length
        ? {
            relay: createCommandAttachmentTransfer(
              auth.token,
              Boolean(getSessionCommandEnvironment()),
              manager.isEncryptedWorkspace()
                ? { token: () => manager.getEncryptedAttachmentToken() }
                : undefined
            ),
          }
        : {}),
    }));
  const inputBlocks = buildCommandInputBlocks(prompt, attachments);
  const repoFullName = resolveProjectGitHubRepo(project);
  const baseBranch = project?.kind === 'local' ? undefined : project?.branch?.trim();
  // An explicit title is final: `user` blocks both the agent-pushed and the
  // locally generated title. Otherwise a replaceable draft covers the gap until
  // the generated title lands, which for ACP-owned titles is after the first turn.
  const title = normalizeCliValue(options.title);
  const draftTitle = title ? undefined : deriveDraftSessionTitle(prompt);
  const isStandaloneCreate = !parentSessionId && conversationPlacement?.kind === 'standalone';
  const logicalParentConversationId: SessionId | null | undefined = parentSessionId
    ? undefined
    : conversationPlacement?.kind === 'standalone'
      ? null
      : conversationPlacement?.parentConversationId;
  const orderKey = await planNewTopLevelSessionOrderKey(manager, {
    id: sessionId,
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(openedBySessionId ? { openedBySessionId } : {}),
    ...(logicalParentConversationId !== undefined
      ? { parentConversationId: logicalParentConversationId }
      : {}),
  });
  const meta = {
    id: sessionId,
    machineId: targetMachine.id,
    createdAt: new Date(getServerNow()).toISOString(),
    userId: sessionOwnerUserId,
    status: SessionStatusFactory.initializing(),
    isArchived: false,
    cliType: agentConfig.cliType,
    agentType: agentConfig.agentType,
    historyBackend: resolveSessionCreateHistoryBackend({
      workspace,
      manager,
      targetMachine,
      requested: options.historyBackend,
    }),
    agentConfigId: agentConfig.id,
    ...(orderKey ? { orderKey } : {}),
    ...(title ? { title, titleSource: 'user' as const } : {}),
    ...(draftTitle ? { title: draftTitle, titleSource: 'draft' as const } : {}),
    ...(project ? { project } : {}),
    ...(repoFullName ? { repoFullName } : {}),
    ...(baseBranch ? { baseBranch } : {}),
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(openedBySessionId ? { openedBySessionId } : {}),
    ...(openedByRootSessionId ? { openedByRootSessionId } : {}),
    ...(openedByBotId ? { openedByBotId } : {}),
    ...(logicalParentConversationId !== undefined
      ? { parentConversationId: logicalParentConversationId }
      : {}),
    ...(options.delegatedRequester ? { unreadMessageAt: null } : {}),
    ...(options.agentRoleId ? { agentRoleId: options.agentRoleId as AgentRoleId } : {}),
    ...(options.agentRoleRevision !== undefined
      ? { agentRoleRevision: options.agentRoleRevision }
      : {}),
    // `agentRoleId`/`agentRoleRevision` are declared on `SessionMeta` now, so
    // the provenance fields no longer need a local intersection here.
  } satisfies SessionMeta;

  const derivedInputId = options.userTurnId ?? uuidV4();
  const derivation = await classifyDelegatedEncryptedInput(
    manager,
    options.delegatedRequester,
    targetMachine.id,
    derivedInputId
  );
  const derivedFrom = derivation?.derivedFrom;
  const userTurn: SessionHistoryInput = {
    id: derivedInputId,
    role: 'user',
    timestamp: meta.createdAt,
    ...(derivedFrom ? { derivedFrom } : {}),
    // Legacy daemons only understand pending input. Host-owned automation
    // always uses the inert prepared protocol; remote creates negotiate it.
    status:
      ownerTarget || machineSupportsPreparedSessionInputProtocol(targetMachine)
        ? 'prepared'
        : 'pending',
    read: !!ownerTarget || machineSupportsPreparedSessionInputProtocol(targetMachine),
    userId: requesterUserId,
    author,
    items: inputBlocksToHistoryItems(inputBlocks),
    inputConfig: {
      ...(options.agentRoleId
        ? {
            agentRoleId: options.agentRoleId as AgentRoleId,
            agentRoleRevision: options.agentRoleRevision,
            agentRoleSnapshot: options.agentRoleSnapshot,
          }
        : {}),
      ...buildCliHistoryInputConfig({
        prompt: buildAgentPrompt(
          composeAgentRolePrompt(options.agentRolePromptPrefix, prompt),
          agentConfig.prompt ?? ''
        ),
        inputBlocks,
        cliType: agentConfig.cliType,
        agentType: agentConfig.agentType,
        mcpServerIds: effectiveDispatchConfig.mcpServerIds,
        memory: effectiveDispatchConfig.memory,
        modeId: effectiveDispatchConfig.modeId ?? undefined,
        modelId: effectiveDispatchConfig.modelId ?? undefined,
        configOptionValues: effectiveDispatchConfig.configOptionValues,
        chainDepth: options.chainDepth,
      }),
      ...(isStandaloneCreate ? { _lodyStandaloneCreate: true as const } : {}),
    },
    fileDiff: [],
    finished: true,
  };
  return { sessionId, meta, userTurn };
}

export async function createSessionResult(
  auth: AuthContext,
  workspace: WorkspaceSummary,
  manager: LoroDocumentManager,
  prompt: string,
  options: CreateOptions,
  dispatchConfig: ResolvedTurnDispatchConfig,
  structuredOutput?: {
    outputMode: StructuredSessionOutputMode;
    timeoutMs: number;
    onEvent?: (event: SessionTurnOutputEvent) => void;
  }
): Promise<{
  sessionId: SessionId;
  machineId: MachineId;
  workspaceId: WorkspaceId;
  userTurnId: string;
  agentConfigId: string;
  project?: ProjectRef;
  parentSessionId?: SessionId;
  openedBySessionId?: SessionId;
  openedByRootSessionId?: SessionId;
  parentConversationId?: SessionId | null;
  completionPromise?: Promise<Awaited<ReturnType<typeof waitForTurnCompletion>>>;
}> {
  const prepared = await prepareSessionInput(
    auth,
    workspace,
    manager,
    prompt,
    options,
    dispatchConfig
  );
  const { sessionId, meta } = prepared;
  const sessionRoomId = getSessionRoomId(sessionId);
  const {
    project,
    parentSessionId,
    openedBySessionId,
    openedByRootSessionId,
    parentConversationId,
  } = meta;
  const requesterUserId = prepared.userTurn.userId!;
  const targetMachine = { id: meta.machineId };
  const agentConfig = { id: meta.agentConfigId! };
  await materializePreparedSessionInput(manager, prepared);
  const sessionDoc = await manager.getOrCreateSessionDoc(sessionId);
  const backend = await createSessionBackend(sessionDoc, meta);

  let completionAbortController: AbortController | undefined;
  let completionPromise: Promise<Awaited<ReturnType<typeof waitForTurnCompletion>>> | undefined;
  // Once the durable dispatch pointer is written the daemon may already be
  // running the turn, so a later failure must not roll the session back.
  let dispatched = false;
  try {
    const userTurn = prepared.userTurn;
    const userTurnId = userTurn.id;
    completionAbortController = structuredOutput ? new AbortController() : undefined;
    completionPromise = structuredOutput
      ? waitForTurnCompletion({
          sessionDoc,
          backend,
          userTurnId,
          outputMode: structuredOutput.outputMode,
          timeoutMs: structuredOutput.timeoutMs,
          signal: completionAbortController?.signal,
          onEvent: structuredOutput.onEvent,
        })
      : undefined;

    if (!(await isPreparedSessionDispatched(manager, prepared))) {
      await updateSessionActivityTimestampsBestEffort(
        manager,
        sessionId,
        undefined,
        options.delegatedRequester ? { skipReadReceipt: true, alertUser: false } : undefined
      );
      await manager.repo.upsertDocMeta(sessionRoomId, {
        status: SessionStatusFactory.idle(),
      } satisfies Partial<SessionMeta>);
    }
    if (!options.delegatedRequester)
      sessionDoc.recordHumanInputReceipt(userTurnId, requesterUserId);
    await commitPreparedSessionDispatch(manager, prepared);
    dispatched = true;
    const daemonTarget = await resolveDaemonTarget({
      auth,
      manager,
      workspaceId: workspace.id as WorkspaceId,
      machineId: targetMachine.id,
    });
    const history = await persistDispatchedSessionWrite({
      sameReplica: daemonTarget.sameReplica,
      manager,
      backend,
      sessionId,
      reason: `session.create:${sessionId}`,
    });
    await dispatchTurnFastPath({
      history,
      auth,
      manager,
      workspaceId: workspace.id as WorkspaceId,
      machineId: targetMachine.id,
      sessionId,
      userTurnId,
      userId: requesterUserId,
      timestamp: userTurn.timestamp,
      inputOrigin: options.delegatedRequester ? 'agent' : 'human',
      inputConfig: userTurn.inputConfig,
    });
    return {
      sessionId,
      machineId: targetMachine.id,
      workspaceId: workspace.id as WorkspaceId,
      userTurnId,
      agentConfigId: agentConfig.id,
      ...(project ? { project } : {}),
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(openedBySessionId ? { openedBySessionId } : {}),
      ...(openedByRootSessionId ? { openedByRootSessionId } : {}),
      ...(parentConversationId !== undefined ? { parentConversationId } : {}),
      completionPromise,
    };
  } catch (error) {
    completionAbortController?.abort();
    await completionPromise?.catch(() => undefined);
    // Only roll back a create that failed BEFORE the durable dispatch pointer
    // was committed. After dispatch, deleting the session would destroy an
    // already-running turn (and its title) — the durable pointer plus Operation
    // store own eventual delivery instead.
    if (!dispatched && !options.sessionId) {
      await rollbackPendingSessionCreate(manager, sessionId);
    }
    throw error;
  }
}

/** Validate a chat target without appending history or dispatching work. */
export async function validateSessionChatTarget(args: {
  auth: AuthContext;
  workspace: WorkspaceSummary;
  manager: LoroDocumentManager;
  sessionId: SessionId;
  requesterUserIdOverride?: string;
  delegatedRequester?: DelegatedSessionRequester;
  workspaceMetaPrewriteSatisfied?: boolean;
  wakeMemo?: CloudMachineWakeMemo;
}): Promise<SessionMeta> {
  const requester = resolveSessionRequester(
    args.auth,
    args.requesterUserIdOverride,
    args.delegatedRequester
  );
  return await validateSessionChatTargetForRequester({
    auth: args.auth,
    workspace: args.workspace,
    manager: args.manager,
    sessionId: args.sessionId,
    requester,
    workspaceMetaPrewriteSatisfied: args.workspaceMetaPrewriteSatisfied,
    wakeMemo: args.wakeMemo,
  });
}

async function validateSessionChatTargetForRequester(args: {
  auth: AuthContext;
  workspace: WorkspaceSummary;
  manager: LoroDocumentManager;
  sessionId: SessionId;
  requester: ResolvedSessionRequester;
  workspaceMetaPrewriteSatisfied?: boolean;
  wakeMemo?: CloudMachineWakeMemo;
}): Promise<SessionMeta> {
  let needsMetaSync = args.workspaceMetaPrewriteSatisfied !== true;
  if (needsMetaSync) {
    const localRecord = await args.manager.repo.getDocMeta(getSessionRoomId(args.sessionId));
    if (localRecord?.meta && !isLoroRepoDocDeleted(localRecord)) {
      const localMeta = localRecord.meta as SessionMeta;
      const { authority } = await resolveDaemonTargetOrThrow({
        auth: args.auth,
        manager: args.manager,
        workspaceId: args.workspace.id as WorkspaceId,
        machineId: localMeta.machineId,
        requesterUserId: args.requester.userId,
      });
      if (authority === 'local-daemon') {
        needsMetaSync = false;
      }
    }
  }
  if (needsMetaSync) {
    await syncWorkspaceMetaForRead(args.manager, `session.chat:${args.sessionId}:prewrite:meta`);
  }
  const session = await resolveSessionMetaOrThrow(args.manager, args.sessionId);
  if (session.isArchived) {
    throw new Error(`Session ${args.sessionId} is archived. Restore it before chatting.`);
  }
  await assertMachineAccess({
    auth: args.auth,
    workspaceId: args.workspace.id as WorkspaceId,
    machineId: session.machineId,
    requester: args.requester,
    localProjectId: session.project?.kind === 'local' ? session.project.localProjectId : undefined,
    manager: args.manager,
  });
  await ensureTargetMachineNotOffline({
    auth: args.auth,
    workspaceId: args.workspace.id as WorkspaceId,
    machineId: session.machineId,
    manager: args.manager,
    wakeCloudMachine: {
      requesterUserId: args.requester.userId,
      ...(session.project?.kind === 'local'
        ? { localProjectId: session.project.localProjectId }
        : {}),
      ...(args.wakeMemo ? { memo: args.wakeMemo } : {}),
    },
  });
  return session;
}

// Cold token/gateway lookup and subscription setup need more time than an offer.
const REMOTE_STEER_CONNECT_TIMEOUT_MS = 15_000;

export const SESSION_CHAT_DELIVERY_MODES = ['queue', 'steer', 'interrupt'] as const;
export type SessionChatDeliveryMode = (typeof SESSION_CHAT_DELIVERY_MODES)[number];

/**
 * What actually happened to an Agent chat at send time. Advisory: absent when
 * the outcome is uncertain or was decided by an earlier attempt or replay.
 */
export type SessionChatDelivery = 'steered' | 'queued' | 'dispatched' | 'interrupt_requested';

const withDelivery = <T extends object>(
  result: T,
  delivery: SessionChatDelivery | undefined
): T & { delivery?: SessionChatDelivery } => (delivery ? { ...result, delivery } : result);

/** Maps a steer verdict to a receipt; rejected steers become ordinary input. */
export const deliveryFromSteerResponse = (
  response: Pick<SessionSteerResponse, 'applied' | 'disposition'>
): SessionChatDelivery | undefined => {
  if (response.applied) return 'steered';
  switch (response.disposition) {
    case 'unsupported':
      return 'queued';
    // stale-turn is ambiguous: promoted to the queue, or consumed after the
    // provider accepted it too late. Report nothing rather than a false queue.
    case 'no-active-turn':
      return 'dispatched';
    default:
      return undefined;
  }
};

async function requestRemoteChatInterrupt(
  auth: AuthContext,
  workspaceId: WorkspaceId,
  manager: LoroDocumentManager,
  machineId: MachineId,
  sessionId: SessionId,
  turnId: string
): Promise<boolean> {
  const machine = await manager.repo.getDocMeta(getMachineRoomId(machineId));
  const fields = getSessionCancelProtocolFields(machine?.meta, uuidV4(), false);
  if (fields.pauseInbox !== false) return false;
  const response = await withMachineRpcClient({ auth, workspaceId, machineId }, async (client) =>
    client.requestSessionCancel({ sessionId, turnId, timeoutMs: 10_000, ...fields })
  );
  return response?.success === true && response.sessionId === sessionId;
}

type SessionChatStructuredOutput = {
  outputMode: StructuredSessionOutputMode;
  timeoutMs: number;
  onEvent?: (event: SessionTurnOutputEvent) => void;
};

type SessionChatOrchestrationOptions<
  DeliveryMode extends SessionChatDeliveryMode = SessionChatDeliveryMode,
> = {
  userTurnId?: string;
  chainDepth?: number;
  bypassSessionQuota?: boolean;
  /** Only the original chat request may steer or interrupt. Replays omit the mode. */
  deliveryMode?: DeliveryMode;
  workspaceMetaPrewriteSatisfied?: boolean;
  prevalidatedTarget?: SessionMeta;
};

type SessionChatResult = {
  sessionId: SessionId;
  machineId: MachineId;
  workspaceId: WorkspaceId;
  userTurnId: string;
  delivery?: SessionChatDelivery;
  completionPromise?: Promise<Awaited<ReturnType<typeof waitForTurnCompletion>>>;
};

/**
 * Steered messages inject into an already-running assistant turn and return
 * without creating a new assistant turn, so `structuredOutput` completion waits
 * are forbidden with `deliveryMode: 'steer'` at both compile time and runtime.
 * Out-of-process callers (`!localHost`, including standalone CLI targeting the
 * same machine) route steers via Machine RPC and await `persistDispatchedSessionWrite`
 * before returning so writes do not strand on one-shot transport teardown.
 */
export async function sendSessionChatResult(
  auth: AuthContext,
  workspace: WorkspaceSummary,
  manager: LoroDocumentManager,
  sessionId: SessionId,
  prompt: string,
  dispatchConfig: ResolvedTurnDispatchConfig,
  structuredOutput?: SessionChatStructuredOutput,
  requesterUserIdOverride?: string,
  orchestration?: SessionChatOrchestrationOptions<Exclude<SessionChatDeliveryMode, 'steer'>>,
  delegatedRequester?: DelegatedSessionRequester,
  input?: { paths?: string[]; attachments?: SessionInputAttachment[] }
): Promise<SessionChatResult>;
export async function sendSessionChatResult(
  auth: AuthContext,
  workspace: WorkspaceSummary,
  manager: LoroDocumentManager,
  sessionId: SessionId,
  prompt: string,
  dispatchConfig: ResolvedTurnDispatchConfig,
  structuredOutput: undefined,
  requesterUserIdOverride?: string,
  orchestration?: SessionChatOrchestrationOptions,
  delegatedRequester?: DelegatedSessionRequester,
  input?: { paths?: string[]; attachments?: SessionInputAttachment[] }
): Promise<SessionChatResult>;
export async function sendSessionChatResult(
  auth: AuthContext,
  workspace: WorkspaceSummary,
  manager: LoroDocumentManager,
  sessionId: SessionId,
  prompt: string,
  dispatchConfig: ResolvedTurnDispatchConfig,
  structuredOutput?: SessionChatStructuredOutput,
  requesterUserIdOverride?: string,
  orchestration?: SessionChatOrchestrationOptions,
  delegatedRequester?: DelegatedSessionRequester,
  input?: { paths?: string[]; attachments?: SessionInputAttachment[] }
): Promise<SessionChatResult> {
  if (structuredOutput && orchestration?.deliveryMode === 'steer') {
    throw new Error('Cannot combine structured completion waiting with steer delivery.');
  }
  const requester = resolveSessionRequester(auth, requesterUserIdOverride, delegatedRequester);
  const requesterUserId = requester.userId;
  const author = resolveSessionInputAuthor(requesterUserId, delegatedRequester);
  const session =
    orchestration?.prevalidatedTarget ??
    (await validateSessionChatTargetForRequester({
      auth,
      workspace,
      manager,
      sessionId,
      requester,
      workspaceMetaPrewriteSatisfied: orchestration?.workspaceMetaPrewriteSatisfied,
    }));

  const daemonTarget = await syncSessionDocUnlessLocalDaemon({
    manager,
    sessionId,
    reason: `session.chat:${sessionId}:prewrite:doc`,
    authorityContext: {
      auth,
      workspaceId: workspace.id as WorkspaceId,
      machineId: session.machineId,
      requesterUserId,
    },
  });
  const sessionDoc = await manager.getOrCreateSessionDoc(sessionId);
  const backend = await createSessionBackend(sessionDoc, await sessionDoc.getMetaState());
  const quotaHistory = orchestration?.bypassSessionQuota
    ? undefined
    : await checkSessionTurnQuotaAndReadHistory({
        manager,
        workspace,
        sessionDoc,
        userTurnId: orchestration?.userTurnId,
      });
  const historyForDefaults = quotaHistory ?? (await readSessionHistoryMetadata(backend.history));
  const inheritedDispatchConfig = resolveTurnDispatchDefaultsFromHistory(
    historyForDefaults,
    session
  );
  const mayApplyBuiltinDefault =
    Boolean(getBuiltinDefaultModeId(session.cliType, session.agentType)) &&
    !dispatchConfig.modeId &&
    typeof dispatchConfig.configOptionValues?.mode !== 'string' &&
    inheritedDispatchConfig?.modeId === undefined &&
    typeof inheritedDispatchConfig?.configOptionValues?.mode !== 'string';
  const { capability, freshness } =
    dispatchConfig.modeId ||
    dispatchConfig.modelId ||
    dispatchConfig.configOptionValues ||
    inheritedDispatchConfig?.modeId !== undefined ||
    inheritedDispatchConfig?.modelId !== undefined ||
    inheritedDispatchConfig?.configOptionValues !== undefined ||
    mayApplyBuiltinDefault
      ? await readAgentAcpCapabilitySnapshot({
          manager,
          workspaceId: workspace.id as WorkspaceId,
          machineId: session.machineId,
          agentConfigId: session.agentConfigId,
        })
      : { capability: undefined, freshness: { confirmed: true as const } };
  const effectiveDispatchConfig = resolveEffectiveSessionChatDispatchConfig({
    dispatchConfig,
    inheritedDispatchConfig,
    target: session,
    capability,
    freshness,
  });
  effectiveDispatchConfig.mcpServerIds =
    dispatchConfig.mcpServerIds !== undefined
      ? [...dispatchConfig.mcpServerIds]
      : (resolveSessionConversationConfig(historyForDefaults).mcpServerIds ?? []);
  const hasExplicitRunConfigOverride = Boolean(
    dispatchConfig.modeId ||
    dispatchConfig.modelId ||
    dispatchConfig.configOptionValues ||
    dispatchConfig.runConfig
  );
  // An unconfigured follow-up retains the target's selected Role, never the sender's.
  // Explicit execution changes clear it rather than claiming an unchanged preset.
  const roleSelection = !hasExplicitRunConfigOverride
    ? resolveSessionConversationConfig(historyForDefaults)
    : undefined;
  const attachments =
    input?.attachments ??
    (await prepareSessionInputAttachments({
      paths: input?.paths ?? [],
      cwd: process.cwd(),
      workspaceId: workspace.id as WorkspaceId,
      sessionId,
      sourceMachineId: auth.machineId,
      targetMachineId: session.machineId,
      ...(input?.paths?.length
        ? {
            relay: createCommandAttachmentTransfer(
              auth.token,
              Boolean(getSessionCommandEnvironment()),
              manager.isEncryptedWorkspace()
                ? { token: () => manager.getEncryptedAttachmentToken() }
                : undefined
            ),
          }
        : {}),
    }));
  const inputBlocks = buildCommandInputBlocks(prompt, attachments);
  const remoteMachine = session.machineId !== auth.machineId;
  const localHost = remoteMachine ? undefined : daemonTarget.localHost;
  const derivedInputId = orchestration?.userTurnId ?? uuidV4();
  const derivation = await classifyDelegatedEncryptedInput(
    manager,
    delegatedRequester,
    session.machineId,
    derivedInputId
  );
  const derivedFrom = derivation?.derivedFrom;
  const maySteer = derivation?.principal !== 'member';
  const activeTurnId = maySteer
    ? localHost
      ? localHost.readActiveTurnId(sessionId)
      : resolveActiveAssistantTurnId(historyForDefaults)
    : undefined;
  // A shared member's derivation never steers another principal's running turn.
  const steerTurnId = orchestration?.deliveryMode === 'steer' ? activeTurnId : undefined;
  const userTurn = await appendUserPromptHistory({
    steer: steerTurnId !== undefined,
    ...(derivedFrom ? { derivedFrom } : {}),
    ...(manager.isEncryptedWorkspace()
      ? { signMachineInput: (input) => manager.signMachineInput(input) }
      : {}),
    inputBlocks,
    sessionDoc,
    prompt,
    userId: requesterUserId,
    author,
    inputConfig: {
      agentRoleId: roleSelection?.agentRoleId ?? null,
      agentRoleRevision: roleSelection?.agentRoleRevision,
      agentRoleSnapshot: roleSelection?.agentRoleSnapshot,
      ...buildCliHistoryInputConfig({
        inputBlocks,
        prompt,
        cliType: session.cliType,
        agentType: session.agentType,
        mcpServerIds: effectiveDispatchConfig.mcpServerIds,
        memory: effectiveDispatchConfig.memory,
        modeId: effectiveDispatchConfig.modeId,
        modelId: effectiveDispatchConfig.modelId,
        configOptionValues: effectiveDispatchConfig.configOptionValues,
        resume: session.acpSessionId ?? undefined,
        chainDepth: orchestration?.chainDepth,
      }),
    },
    preallocatedId: orchestration?.userTurnId ?? (derivation ? derivedInputId : undefined),
  });
  const userTurnId = userTurn.id;
  const result = {
    sessionId,
    machineId: session.machineId,
    workspaceId: workspace.id as WorkspaceId,
    userTurnId,
  };
  // Local steer recovery stays execution-owned. A remote or out-of-process replay
  // may instead be an orphan left by a sender crash or failed fallback write; never offer it twice.
  if (userTurn.existingStatus === 'pending_apply') {
    if (localHost) return result;
    const promoted = await backend.applyHistoryAction({
      kind: 'user-status',
      turnId: userTurnId,
      status: 'pending',
      onlyPendingApply: true,
    });
    if (!promoted.matched) return result;
  }
  const persistWrite = () =>
    persistDispatchedSessionWrite({
      sameReplica: daemonTarget.sameReplica,
      manager,
      backend,
      sessionId,
      reason: `session.chat:${sessionId}:${userTurnId}`,
    });
  const steerInputConfig =
    userTurn.inputConfig && !hasExplicitRunConfigOverride
      ? (() => {
          const {
            modelId: _inheritedModelId,
            modeId: _inheritedModeId,
            configOptionValues: _inheritedConfigOptionValues,
            ...rest
          } = userTurn.inputConfig;
          return rest;
        })()
      : userTurn.inputConfig;
  const chatActivityOptions = delegatedRequester
    ? ({ skipReadReceipt: true, alertUser: false } as const)
    : undefined;
  if (steerTurnId !== undefined && userTurn.existingStatus === undefined && steerInputConfig) {
    if (!delegatedRequester) sessionDoc.recordHumanInputReceipt(userTurnId, requesterUserId);
    await updateSessionActivityTimestampsBestEffort(
      manager,
      sessionId,
      undefined,
      chatActivityOptions
    );
    if (localHost) {
      const response = await localHost.steerSession({
        sessionId,
        expectedTurnId: steerTurnId,
        userTurnId,
        userId: requesterUserId,
        timestamp: userTurn.timestamp,
        inputConfig: steerInputConfig,
      });
      return withDelivery(result, deliveryFromSteerResponse(response));
    }
    // Bound setup separately. Late setup must never send after fallback.
    let accepting = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const inputConfig = steerInputConfig;
    const setupTimeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        accepting = false;
        resolve(null);
      }, REMOTE_STEER_CONNECT_TIMEOUT_MS);
    });
    const request = withMachineRpcClient(
      {
        auth,
        workspaceId: workspace.id as WorkspaceId,
        control: { session, manager },
        machineId: session.machineId,
      },
      async (client) => {
        if (!accepting) return null;
        clearTimeout(timer);
        timer = undefined;
        return client.requestSessionSteer({
          sessionId,
          expectedTurnId: steerTurnId,
          userTurnId,
          userId: requesterUserId,
          timestamp: userTurn.timestamp,
          inputConfig,
          timeoutMs: client.sessionSteerTimeoutMs ?? 5_000,
        });
      }
    );
    try {
      const response = await Promise.race([request, setupTimeout]);
      if (response?.applied || response?.recoveryOwned) {
        if (response.applied) {
          await backend.applyHistoryAction({
            kind: 'user-status',
            turnId: userTurnId,
            status: 'processing',
            deliveredSteer: true,
            onlyPendingApply: true,
          });
        }
        await persistWrite();
        return withDelivery(result, deliveryFromSteerResponse(response));
      }
    } catch {
      // Setup, transport and response failures never fail the accepted chat.
    } finally {
      accepting = false;
      if (timer !== undefined) clearTimeout(timer);
    }
    // An RPC lost before arrival has no execution-owned recovery. pending_apply
    // is skipped forever by dispatch, so prefer a possible duplicate follow-up
    // over an orphan. Never retry the steer; preserve any already-settled status.
    getLogger('session').warn(
      `Remote steer unconfirmed; queueing follow-up ${sessionId}/${userTurnId}`
    );
    const promoted = await backend.applyHistoryAction({
      kind: 'user-status',
      turnId: userTurnId,
      status: 'pending',
      onlyPendingApply: true,
    });
    const current = await readHistoryEntry(backend, userTurnId);
    if (!promoted.matched && current?.status !== 'pending' && current?.status !== 'seen')
      return result;
  }
  // Retries and replays must never steer or interrupt a successor.
  let ordinaryDelivery: SessionChatDelivery | undefined =
    orchestration?.deliveryMode === undefined || !maySteer || userTurn.existingStatus !== undefined
      ? undefined
      : activeTurnId === undefined
        ? 'dispatched'
        : 'queued';
  const completionAbortController = structuredOutput ? new AbortController() : undefined;
  const completionPromise = structuredOutput
    ? waitForTurnCompletion({
        sessionDoc,
        backend,
        userTurnId,
        outputMode: structuredOutput.outputMode,
        timeoutMs: structuredOutput.timeoutMs,
        signal: completionAbortController?.signal,
        onEvent: structuredOutput.onEvent,
      })
    : undefined;

  // Once the durable dispatch pointer is written the daemon may already be
  // running the turn, so a later failure must not un-dispatch it.
  let dispatched = false;
  try {
    await updateSessionActivityTimestampsBestEffort(
      manager,
      sessionId,
      undefined,
      chatActivityOptions
    );
    if (!delegatedRequester) sessionDoc.recordHumanInputReceipt(userTurnId, requesterUserId);
    await writeDispatchPointer({ manager, sessionId, userTurnId });
    dispatched = true;
    const history = await persistWrite();
    const machineAccepted = await dispatchTurnFastPath({
      history,
      auth,
      manager,
      workspaceId: workspace.id as WorkspaceId,
      machineId: session.machineId,
      sessionId,
      userTurnId,
      userId: requesterUserId,
      timestamp: userTurn.timestamp,
      inputOrigin: delegatedRequester ? 'agent' : 'human',
      inputConfig: userTurn.inputConfig,
    });
    if (history === 'pending' && !machineAccepted && ordinaryDelivery === 'dispatched') {
      ordinaryDelivery = 'queued';
    }
    if (
      orchestration?.deliveryMode === 'interrupt' &&
      ordinaryDelivery === 'queued' &&
      machineAccepted &&
      activeTurnId &&
      requesterUserId === auth.userId &&
      session.userId === requesterUserId &&
      delegatedRequester?.author?.sessionId !== sessionId
    ) {
      try {
        const stopped = !localHost
          ? await requestRemoteChatInterrupt(
              auth,
              workspace.id as WorkspaceId,
              manager,
              session.machineId,
              sessionId,
              activeTurnId
            )
          : localHost.readActiveTurnId(sessionId) === activeTurnId &&
            (await localHost.cancelSession?.(sessionId, activeTurnId, 'interrupt'))?.success;
        if (stopped) ordinaryDelivery = 'interrupt_requested';
      } catch {
        // A missing stop reply does not undo the accepted chat.
      }
    }
    return {
      sessionId,
      machineId: session.machineId,
      workspaceId: workspace.id as WorkspaceId,
      userTurnId,
      ...(ordinaryDelivery ? { delivery: ordinaryDelivery } : {}),
      completionPromise,
    };
  } catch (error) {
    completionAbortController?.abort();
    await completionPromise?.catch(() => undefined);
    // Only unwind the appended user turn if it was never durably dispatched.
    // After dispatch, removing the history entry and clearing the pointer would
    // corrupt a turn the daemon is already executing.
    if (!dispatched) {
      await removeHistoryEntryById(sessionDoc, userTurnId);
      await manager.repo
        .upsertDocMeta(getSessionRoomId(sessionId), {
          latestUserMsgId: undefined,
        } satisfies Partial<SessionMeta>)
        .catch(() => undefined);
    }
    throw error;
  }
}

async function buildSessionShowResult(
  workspace: WorkspaceSummary,
  manager: LoroDocumentManager,
  sessionId: SessionId
): Promise<SessionShowResult> {
  const session = await resolveSessionMetaOrThrow(manager, sessionId);
  const backend = await openSessionReadPort(manager, sessionId);
  const [directory, queue] = await Promise.all([
    backend.readHistoryDirectory(0, Number.MAX_SAFE_INTEGER),
    backend.getMessageQueue(),
  ]);

  return {
    workspace,
    session,
    historyCount: directory.length,
    latestHistoryAt: sessionHistoryActivityAt(directory[directory.length - 1]?.scalars),
    messageQueueCount: queue.length,
  };
}

export function deriveSessionLiveStatus(machineStatus: {
  online: boolean;
  state?: 'idle' | 'initializing' | 'running' | 'waiting' | 'unknown';
  message?: string;
}): SessionStatusResult['liveStatus'] {
  if (!machineStatus.online) {
    return {
      state: 'unavailable',
      source: 'none',
      ...(machineStatus.message ? { reason: machineStatus.message } : {}),
    };
  }
  if (machineStatus.state) {
    return {
      state: machineStatus.state,
      source: 'machine',
      ...(machineStatus.message ? { reason: machineStatus.message } : {}),
    };
  }
  return {
    state: 'unavailable',
    source: 'none',
    reason: machineStatus.message ?? 'Session live status is unavailable.',
  };
}

async function readSessionLiveStatus(args: {
  auth: AuthContext;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  sessionId: SessionId;
  manager: Pick<LoroDocumentManager, 'getMachinePresenceView'>;
}): Promise<{
  machineOnline: boolean;
  liveStatus: SessionStatusResult['liveStatus'];
}> {
  let presence: MachinePresence;
  try {
    presence = await ensureTargetMachineNotOffline(args);
  } catch (error) {
    return {
      machineOnline: false,
      liveStatus: deriveSessionLiveStatus({ online: false, message: formatErrorMessage(error) }),
    };
  }
  // Presence owns online/offline; the live-status RPC only adds freshness. With
  // unknown presence, an answered RPC is the only online evidence.
  const unknownPresence = presence === 'unknown';
  try {
    const response = await withMachineRpcClient(
      args,
      async (client) =>
        await client.requestSessionLiveStatus({ sessionId: args.sessionId, timeoutMs: 10_000 })
    );
    if (!response?.success) {
      return {
        machineOnline: !unknownPresence || response !== null,
        liveStatus: deriveSessionLiveStatus({
          online: true,
          message: response?.error ?? 'Target machine did not answer the live status request.',
        }),
      };
    }
    return {
      machineOnline: true,
      liveStatus: deriveSessionLiveStatus({
        online: true,
        state: response.state,
        message: response.reason,
      }),
    };
  } catch (error) {
    return {
      machineOnline: !unknownPresence,
      liveStatus: deriveSessionLiveStatus({
        online: true,
        message: formatErrorMessage(error),
      }),
    };
  }
}

export type SessionLiveStatusBatchItem = {
  sessionId: SessionId;
  /** Three-state; an unanswered RPC never turns unknown presence into offline. */
  machinePresence: MachinePresence;
  state?: string;
  fresh: boolean;
  observedAt?: number;
  reason?: string;
  /** Present only when the owning daemon supports and could read it. */
  activity?: SessionLiveActivity;
};

/** Reuse one Machine RPC client for every Session owned by that Machine. */
export async function readSessionLiveStatusesMany(args: {
  /** One presence view and one live-status budget for the whole list, across batches.
   * Only detailed status requests need the owner's activity history and queue. */
  list?: {
    readonly machines: MachinePresenceView;
    readonly startedAt: number;
    readonly batchesLeft: number;
  };
  auth: AuthContext;
  workspaceId: WorkspaceId;
  sessions: ReadonlyArray<Pick<SessionMeta, 'id' | 'machineId'>>;
  manager: Pick<LoroDocumentManager, 'getMachinePresenceView'> & {
    repo?: Pick<LoroDocumentManager['repo'], 'getDocMeta'>;
  };
}): Promise<Map<SessionId, SessionLiveStatusBatchItem>> {
  const { localHost, isLocalEnvironment } = await resolveDaemonTarget({
    auth: args.auth,
    workspaceId: args.workspaceId,
    machineId: args.auth.machineId,
    manager: args.manager,
  });
  const wantActivity = !args.list;
  const groups = new Map<MachineId, Array<Pick<SessionMeta, 'id' | 'machineId'>>>();
  for (const session of args.sessions) {
    const group = groups.get(session.machineId) ?? [];
    group.push(session);
    groups.set(session.machineId, group);
  }
  const output = new Map<SessionId, SessionLiveStatusBatchItem>();
  const unavailable = (sessionId: SessionId, machinePresence: MachinePresence, error: unknown) => {
    output.set(sessionId, {
      sessionId,
      machinePresence,
      fresh: false,
      reason: formatErrorMessage(error),
    });
  };
  // In-process and remote snapshots have the same contract. One failed call
  // cannot erase successful siblings or turn uncertain presence into offline.
  const observe = async (
    sessionId: SessionId,
    presence: MachinePresence,
    request: () => Promise<SessionLiveStatusResponse | null>
  ) => {
    try {
      const response = await request();
      output.set(sessionId, {
        sessionId,
        machinePresence: response ? 'online' : presence,
        fresh: response?.success === true,
        ...(response ? { state: response.state } : {}),
        ...(response?.success ? { observedAt: response.observedAtMs } : {}),
        ...(response?.success === false ? { reason: response.error } : {}),
        ...(response?.success && response.activity ? { activity: response.activity } : {}),
      });
    } catch (error) {
      unavailable(sessionId, presence, error);
    }
  };
  await Promise.all(
    [...groups].map(async ([machineId, sessions]) => {
      // Never route a different Machine or an unverified workspace through this host.
      const local = localHost?.readLiveStatus;
      if (machineId === args.auth.machineId && local) {
        for (const { id } of sessions) await observe(id, 'online', () => local(id, wantActivity));
        return;
      }
      if (isLocalEnvironment) {
        for (const { id } of sessions)
          unavailable(id, 'offline', 'Machine unavailable in local workspace');
        return;
      }
      let presence: MachinePresence;
      try {
        if (args.list && machineId !== args.auth.machineId) {
          presence = classifyMachinePresence(args.list.machines, machineId);
          if (presence === 'offline') throw new MachineOfflineError({ machineId });
        } else {
          presence = await ensureTargetMachineNotOffline({ ...args, machineId });
        }
      } catch (error) {
        const offline = error instanceof MachineOfflineError || machineId === args.auth.machineId;
        for (const { id } of sessions) unavailable(id, offline ? 'offline' : 'unknown', error);
        return;
      }
      // Share unused time with later batches. A single stalled owner should
      // not use the entire budget before other Machines have been queried.
      const timeoutMs = args.list
        ? Math.ceil((10_000 - (performance.now() - args.list.startedAt)) / args.list.batchesLeft)
        : 10_000;
      if (timeoutMs <= 0) return;
      // Older daemons reject the activity flag, so only ask machines advertising it.
      const includeActivity =
        wantActivity &&
        (await args.manager.repo
          ?.getDocMeta(getMachineRoomId(machineId))
          .then((record) =>
            machineSupportsProtocolCapability(
              record?.meta as MachineMeta,
              MACHINE_PROTOCOL_CAPABILITIES.sessionLiveActivity
            )
          )
          .catch(() => false));
      try {
        await withMachineRpcClient(
          { auth: args.auth, workspaceId: args.workspaceId, machineId },
          (client) =>
            Promise.all(
              sessions.map(({ id }) =>
                observe(id, presence, () =>
                  client.requestSessionLiveStatus({
                    sessionId: id,
                    timeoutMs,
                    ...(includeActivity ? { includeActivity: true } : {}),
                  })
                )
              )
            )
        );
      } catch (error) {
        for (const { id } of sessions) if (!output.has(id)) unavailable(id, presence, error);
      }
    })
  );
  return output;
}

async function buildSessionStatusResult(
  auth: AuthContext,
  workspace: WorkspaceSummary,
  manager: LoroDocumentManager,
  sessionId: SessionId
): Promise<SessionStatusResult> {
  const session = await resolveSessionMetaOrThrow(manager, sessionId);
  const backend = await openSessionReadPort(manager, sessionId);
  const history = await readSessionHistoryMetadata(backend.history);
  const assistantTurnId = resolveActiveAssistantTurnId(history);
  const live = await readSessionLiveStatus({
    auth,
    workspaceId: workspace.id as WorkspaceId,
    machineId: session.machineId,
    sessionId,
    manager,
  });

  return {
    workspace,
    sessionId,
    status: session.status,
    liveStatus: live.liveStatus,
    machineId: session.machineId,
    machineOnline: live.machineOnline,
    agent: {
      cliType: session.cliType,
      agentType: session.agentType,
      ...(session.agentConfigId ? { agentConfigId: session.agentConfigId } : {}),
    },
    archived: session.isArchived === true,
    ...(assistantTurnId
      ? {
          activeTurn: {
            assistantTurnId,
            ...(session.processingUserMsgId
              ? { processingUserMsgId: session.processingUserMsgId }
              : {}),
            ...(session.latestUserMsgId ? { latestUserMsgId: session.latestUserMsgId } : {}),
          },
        }
      : {}),
    ...(session.openedBySessionId ? { openedBySessionId: session.openedBySessionId } : {}),
    ...(session.openedByRootSessionId
      ? { openedByRootSessionId: session.openedByRootSessionId }
      : {}),
    ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
    ...(session.latestUserMsgId ? { latestUserMsgId: session.latestUserMsgId } : {}),
    ...(session.processingUserMsgId ? { processingUserMsgId: session.processingUserMsgId } : {}),
    ...(session.lastHandledUserMsgId ? { lastHandledUserMsgId: session.lastHandledUserMsgId } : {}),
  };
}

function printHumanSessionList(sessions: SessionMeta[]): void {
  if (sessions.length === 0) {
    console.log('No sessions found.');
    return;
  }

  console.log(
    renderTerminalTable(
      [
        { header: 'ID' },
        { header: 'Status' },
        { header: 'State' },
        { header: 'Repo' },
        { header: 'Title' },
      ],
      sessions.map((session) => [
        session.id,
        session.status?.type ?? 'unknown',
        session.isArchived ? 'archived' : 'active',
        normalizeCliValue(session.repoFullName),
        normalizeCliValue(session.title),
      ])
    )
  );
}

function printHumanSessionShow(result: SessionShowResult): void {
  const session = result.session;
  console.log(`id: ${session.id}`);
  console.log(`workspace: ${result.workspace.slug ?? result.workspace.id}`);
  console.log(`machine: ${session.machineId}`);
  console.log(`status: ${session.status?.type ?? 'unknown'}`);
  console.log(`archived: ${session.isArchived === true ? 'yes' : 'no'}`);
  console.log(`title: ${normalizeCliValue(session.title) ?? '-'}`);
  console.log(`agent: ${session.cliType}/${session.agentType}`);
  console.log(`agentConfigId: ${session.agentConfigId ?? '-'}`);
  console.log(`parentSessionId: ${session.parentSessionId ?? '-'}`);
  console.log(`openedBySessionId: ${session.openedBySessionId ?? '-'}`);
  console.log(`openedByRootSessionId: ${session.openedByRootSessionId ?? '-'}`);
  console.log(`repo: ${normalizeCliValue(session.repoFullName) ?? '-'}`);
  console.log(`baseBranch: ${session.baseBranch ?? '-'}`);
  console.log(`branch: ${session.branchName ?? '-'}`);
  console.log(`historyCount: ${result.historyCount}`);
  console.log(`messageQueueCount: ${result.messageQueueCount}`);
  console.log(`createdAt: ${session.createdAt}`);
  console.log(`lastHistoryAt: ${result.latestHistoryAt ?? '-'}`);
}

function printHumanSessionStatus(result: SessionStatusResult): void {
  console.log(`id: ${result.sessionId}`);
  console.log(`workspace: ${result.workspace.slug ?? result.workspace.id}`);
  console.log(`machine: ${result.machineId}`);
  console.log(`status: ${result.status?.type ?? 'unknown'}`);
  console.log(`liveStatus: ${result.liveStatus.state}`);
  console.log(`machineOnline: ${result.machineOnline ? 'yes' : 'no'}`);
  console.log(`archived: ${result.archived ? 'yes' : 'no'}`);
  console.log(`agent: ${result.agent.cliType}/${result.agent.agentType}`);
  console.log(`agentConfigId: ${result.agent.agentConfigId ?? '-'}`);
  console.log(`activeTurn: ${result.activeTurn?.assistantTurnId ?? '-'}`);
  console.log(`openedBySessionId: ${result.openedBySessionId ?? '-'}`);
  console.log(`openedByRootSessionId: ${result.openedByRootSessionId ?? '-'}`);
  console.log(`parentSessionId: ${result.parentSessionId ?? '-'}`);
}

export async function runSessionCommand(
  options: CommonOptions,
  action: () => Promise<void>
): Promise<void> {
  if (options.debug) {
    rootLogger.setDebug(true);
  }

  // Keep diagnostics off stdout through setup, action, cleanup, and exit flushing.
  const restoreLogging = options.json || options.jsonl ? routeLoggerToStderr() : () => {};
  try {
    await syncCommandTime('session');
    await action();
    await exitSessionCommand(0);
  } catch (error) {
    const message = formatErrorMessage(error);
    const structuredOutputPayload =
      error && typeof error === 'object' && 'structuredOutputPayload' in error
        ? (error as { structuredOutputPayload?: unknown }).structuredOutputPayload
        : undefined;
    if (options.json || options.jsonl) {
      printJson(
        structuredOutputPayload ??
          (options.jsonl ? { type: 'error', error: message } : { ok: false, error: message })
      );
    } else {
      getLogger('session').error(message);
    }
    await exitSessionCommand(1);
  } finally {
    restoreLogging();
  }
}

function shouldForceExitSessionProcess(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.VITEST !== 'true' && env.NODE_ENV !== 'test';
}

async function flushWritableStream(stream: NodeJS.WriteStream): Promise<void> {
  if (stream.destroyed || !stream.writable) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    stream.write('', (error?: Error | null) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

async function exitSessionCommand(code: number): Promise<void> {
  process.exitCode = code;
  if (!shouldForceExitSessionProcess()) {
    // In tests we do not force-exit, so still flush analytics best-effort.
    await flushTelemetry();
    return;
  }

  try {
    await flushTelemetry();
    await Promise.all([flushWritableStream(process.stdout), flushWritableStream(process.stderr)]);
  } finally {
    process.exit(code);
  }
}

const sessionCreateCommand = new Command('create')
  .description('Create a new session')
  .option('--workspace <selector>', 'Target workspace id, slug, or name')
  .option('--machine <idOrName>', 'Target machine id or name')
  .option('--agent <idOrName>', 'Agent config id or name')
  .option('--agent-config <idOrName>', 'Agent config id or name')
  .option(
    '--agent-role <idOrName>',
    'Agent Role id or name; the Role overrides --machine, --agent(-config), --mode, --model and --config-option'
  )
  .option('--parent <sessionId>', 'Parent session whose work context should be reused')
  .option('--use-current-session-as-parent', 'Use LODY_SESSION_ID as the parent session')
  .option(
    '--standalone',
    'Create a top-level conversation even when run inside a session, instead of a sub-conversation'
  )
  .option('--title <title>', 'Fixed session title (default: generated from the prompt)')
  .option('--repo <owner/repo>', 'GitHub repository to attach (always runs in a worktree)')
  .option(
    '--gitlab-repo <group/repo>',
    'GitLab repository path to attach (always runs in a worktree)'
  )
  .option('--gitlab-base-url <url>', 'GitLab host base URL (default: https://gitlab.com)')
  .option('--local-project <id|name|path>', 'Local project id, name, or root path')
  .option(
    '--worktree',
    'Create an isolated git worktree (only for --local-project; --repo/--gitlab-repo always use a worktree)'
  )
  .option(
    '--branch <name>',
    'Existing base branch to start from (must exist on origin for --repo/--gitlab-repo, or in git for --local-project; omit to use the default/current branch and auto-create session/<id>)'
  )
  .option(
    '--new-branch <name>',
    'Create a new git branch with this exact name from --branch (or default/current branch)'
  )
  .option('--mode <modeId>', 'ACP mode override')
  .option('--mcp-server-ids <json>', 'MCP ids as a JSON array; [] disables all')
  .option('--model <modelId>', 'ACP model override')
  .option(
    '--config-option <keyValue>',
    'ACP config option override in key=value form; repeatable',
    collectListOption,
    []
  )
  .option(
    '--env <keyValue>',
    'Deprecated per-session env override; configure env on the agent config instead',
    collectListOption,
    []
  )
  .option('--attach <path>', 'Attach a file from this machine; repeatable', collectListOption, [])
  .option('--prompt <text>', 'Prompt text')
  .option('--prompt-file <path>', 'Read prompt text from file, or - for stdin')
  .option('--json', 'Print JSON output')
  .option('--jsonl', 'Print JSON Lines output')
  .option('--wait', 'Wait for the assistant turn to complete before exiting')
  .option('--timeout <seconds>', 'Wait timeout in seconds for --wait', parsePositiveIntOption)
  .option(
    '--history-backend <kind>',
    'History backend for this session (default: loro)',
    parseSessionHistoryBackend
  )
  .option('--debug', 'Enable debug output')
  .argument('[prompt]', 'Prompt text')
  .action(async (promptArg: string | undefined, options: CreateOptions) => {
    await runSessionCommand(options, async () => {
      const outputMode = resolveStructuredOutputMode(options);
      const createStartMs = Date.now();
      captureSessionCommandEvent('session_create_started', { output_mode: outputMode });
      try {
        const rustTarget = await resolveRustLocalControlTarget(options.workspace);
        if (rustTarget) {
          assertSupportedLocalIpcOptions('session create', [
            ['--wait', shouldWaitForSessionCompletion(options)],
            ['--agent-role', Boolean(options.agentRole)],
            ['--machine', Boolean(options.machine)],
            ['--parent', Boolean(options.parent)],
            ['--use-current-session-as-parent', options.useCurrentSessionAsParent === true],
            ['--repo', Boolean(options.repo)],
            ['--gitlab-repo', Boolean(options.gitlabRepo)],
            ['--gitlab-base-url', Boolean(options.gitlabBaseUrl)],
            ['--config-option', Boolean(options.configOption?.length)],
            ['--env', Boolean(options.env?.length)],
            ['--attach', Boolean(options.attach?.length)],
            ['--history-backend', Boolean(options.historyBackend)],
          ]);
          const prompt = await readPromptText(options, promptArg);
          const localSelection = parseCreateProjectSelection(options, {
            hasParent: Boolean(
              normalizeCliValue(options.parent) || options.useCurrentSessionAsParent === true
            ),
          });
          const mcpServerIds =
            options.mcpServerIds !== undefined
              ? parseCliMcpServerIds(options.mcpServerIds)
              : undefined;
          const response = await createLocalSessionViaRustIpc(rustTarget, prompt, {
            agent: normalizeCliValue(options.agent),
            agentConfig: normalizeCliValue(options.agentConfig),
            localProject: localSelection?.kind === 'local' ? localSelection.selector : undefined,
            worktree: localSelection?.kind === 'local' ? localSelection.worktree : undefined,
            branch: localSelection?.branch,
            newBranch: localSelection?.newBranch,
            mode: normalizeCliValue(options.mode),
            model: normalizeCliValue(options.model),
            mcpServerIds,
            title: normalizeCliValue(options.title),
          });
          if (outputMode === 'human') {
            console.log(response.sessionId);
          } else {
            printJson(response);
          }
          return;
        }
        const auth = getAuthContextOrThrow();
        const workspace = await resolveWorkspaceOrThrow(auth, options.workspace);
        const prompt = await readPromptText(options, promptArg);
        await withWorkspaceManager(auth, workspace, async (manager) => {
          const agentRoleSelector = normalizeCliValue(options.agentRole);
          const resolvedAgentRole = agentRoleSelector
            ? await resolveAgentRoleCreateFromCatalog({
                manager,
                workspaceId: workspace.id as WorkspaceId,
                selector: agentRoleSelector,
                prompt,
                overrides: options,
              })
            : undefined;
          let effectivePrompt = prompt;
          let dispatchConfig: ResolvedTurnDispatchConfig;
          if (resolvedAgentRole) {
            if (resolvedAgentRole.ignoredOverrides.length > 0) {
              console.error(
                `Warning: --agent-role ${resolvedAgentRole.role.id} overrides ${resolvedAgentRole.ignoredOverrides.join(', ')}; the Role's machine, agent config, and run configuration take precedence.`
              );
            }
            applyAgentRoleCreateTarget(options, resolvedAgentRole);
            effectivePrompt = resolvedAgentRole.prompt;
            dispatchConfig = resolvedAgentRole.dispatchConfig;
          } else {
            dispatchConfig = resolveTurnDispatchConfig({
              mode: options.mode,
              model: options.model,
              configOption: options.configOption,
            });
          }
          if (options.mcpServerIds !== undefined) {
            dispatchConfig.mcpServerIds = parseCliMcpServerIds(options.mcpServerIds);
          }
          const shouldWaitForCompletion = shouldWaitForSessionCompletion(options);
          const result = await createSessionResult(
            auth,
            workspace,
            manager,
            effectivePrompt,
            options,
            dispatchConfig,
            shouldWaitForCompletion
              ? {
                  outputMode: outputMode === 'human' ? 'json' : outputMode,
                  timeoutMs: resolveStructuredOutputTimeoutMs(options.timeout),
                  onEvent: outputMode === 'jsonl' ? (event) => printJson(event) : undefined,
                }
              : undefined
          );
          const response = {
            ok: true,
            sessionId: result.sessionId,
            workspaceId: result.workspaceId,
            machineId: result.machineId,
            agentConfigId: result.agentConfigId,
            userTurnId: result.userTurnId,
            ...(result.parentSessionId ? { parentSessionId: result.parentSessionId } : {}),
            ...(result.openedBySessionId ? { openedBySessionId: result.openedBySessionId } : {}),
            ...(result.openedByRootSessionId
              ? { openedByRootSessionId: result.openedByRootSessionId }
              : {}),
          };

          if (!shouldWaitForCompletion) {
            captureSessionCommandEvent(
              'session_create_succeeded',
              { output_mode: outputMode, turn_duration_ms: Date.now() - createStartMs },
              { distinctId: auth.machineId }
            );
            if (outputMode === 'human') {
              console.log(result.sessionId);
            } else {
              printJson(response);
            }
            return;
          }

          if (outputMode === 'json') {
            try {
              const completionPromise = result.completionPromise;
              if (!completionPromise) {
                throw new Error('Missing completion promise for structured session create output.');
              }
              const completedTurn = await completionPromise;
              captureSessionCommandEvent(
                'session_create_succeeded',
                {
                  output_mode: outputMode,
                  turn_duration_ms: completedTurn.durationMs,
                },
                { distinctId: auth.machineId }
              );
              printJson({
                ...response,
                turnId: completedTurn.turnId,
                content: completedTurn.content,
                durationMs: completedTurn.durationMs,
              });
            } catch (error) {
              throw buildStructuredWaitError(
                outputMode,
                result.sessionId,
                result.userTurnId,
                error
              );
            }
            return;
          }

          if (outputMode === 'jsonl') {
            try {
              const completionPromise = result.completionPromise;
              if (!completionPromise) {
                throw new Error('Missing completion promise for structured session create output.');
              }
              const completedTurn = await completionPromise;
              captureSessionCommandEvent(
                'session_create_succeeded',
                {
                  output_mode: outputMode,
                  turn_duration_ms: completedTurn.durationMs,
                },
                { distinctId: auth.machineId }
              );
            } catch (error) {
              throw buildStructuredWaitError(
                outputMode,
                result.sessionId,
                result.userTurnId,
                error
              );
            }
            return;
          }

          console.log(result.sessionId);
          const completionPromise = result.completionPromise;
          if (!completionPromise) {
            throw new Error('Missing completion promise for session create --wait output.');
          }
          const completedTurn = await completionPromise;
          captureSessionCommandEvent(
            'session_create_succeeded',
            {
              output_mode: outputMode,
              turn_duration_ms: completedTurn.durationMs,
            },
            { distinctId: auth.machineId }
          );
          console.log('');
          console.log(renderAssistantTurnCompletion(completedTurn.content));
        });
      } catch (error) {
        captureSessionCommandEvent('session_create_failed', {
          output_mode: outputMode,
          turn_duration_ms: Date.now() - createStartMs,
        });
        throw error;
      }
    });
  })
  .addHelpText(
    'after',
    `
Examples:
  GitHub / GitLab repo mode (always creates an isolated worktree; do not pass --worktree):
    # Branch from the repo default branch and auto-create session/<id>
    lody session create --repo owner/repo "Fix login redirect"

    # Branch from an existing origin branch (--branch must already exist on origin)
    lody session create --repo owner/repo --branch release/1.2 "Backport fix"

    # Create a new branch with an explicit name (from default branch or --branch <base>)
    lody session create --repo owner/repo --new-branch fix/login-redirect "Fix login redirect"
    lody session create --repo owner/repo --branch release/1.2 --new-branch fix/backport "Backport fix"

  Local project mode (--local-project <id|name|path>):
    # Run directly in the local directory (omit --branch to keep current checkout)
    lody session create --local-project . "Inspect build errors"

    # Run in an isolated git worktree from current/default branch (auto-creates a new branch)
    lody session create --local-project . --worktree "Refactor parser"

    # Run in an isolated git worktree with an explicit new branch name from an existing base
    lody session create --local-project . --worktree --branch main --new-branch feat/parser "Refactor parser"
`
  );

const sessionChatCommand = new Command('chat')
  .description('Send a new user prompt to an existing session')
  .option('--workspace <selector>', 'Target workspace id, slug, or name')
  .option('--mode <modeId>', 'ACP mode override')
  .option('--mcp-server-ids <json>', 'MCP ids as a JSON array; [] disables all')
  .option('--model <modelId>', 'ACP model override')
  .option(
    '--config-option <keyValue>',
    'ACP config option override in key=value form; repeatable',
    collectListOption,
    []
  )
  .option('--attach <path>', 'Attach a file from this machine; repeatable', collectListOption, [])
  .option(
    '--delivery-mode <mode>',
    'Delivery mode for a busy target session: queue, steer or interrupt (stop the current turn and send)'
  )
  .option(
    '--steer',
    'Steer an active turn instead of queueing (shorthand for --delivery-mode steer)'
  )
  .option('--prompt <text>', 'Prompt text')
  .option('--prompt-file <path>', 'Read prompt text from file, or - for stdin')
  .option('--json', 'Print JSON output')
  .option('--jsonl', 'Print JSON Lines output')
  .option('--wait', 'Wait for the assistant turn to complete before exiting')
  .option('--timeout <seconds>', 'Wait timeout in seconds for --wait', parsePositiveIntOption)
  .option('--debug', 'Enable debug output')
  .argument('[sessionId]', 'Session ID; falls back to LODY_SESSION_ID')
  .argument('[prompt]', 'Prompt text')
  .action(
    async (
      sessionIdArg: string | undefined,
      promptArg: string | undefined,
      options: ChatOptions
    ) => {
      await runSessionCommand(options, async () => {
        const outputMode = resolveStructuredOutputMode(options);
        const deliveryMode = resolveChatDeliveryMode(options);
        const stdinState = shouldReadStdinForChatArgResolution({
          sessionIdArg,
          promptArg,
          envSessionId: process.env.LODY_SESSION_ID,
          prompt: options.prompt,
          promptFile: options.promptFile,
          stdinIsTty: process.stdin.isTTY,
        })
          ? await readPromptStdinState()
          : { wasRead: false };
        const { sessionId: rawSessionId, positionalPrompt } = resolveChatArgs({
          sessionIdArg,
          promptArg,
          envSessionId: process.env.LODY_SESSION_ID,
          hasNonPositionalPromptSource:
            Boolean(options.attach?.length) ||
            hasNonPositionalPromptSource({
              prompt: options.prompt,
              promptFile: options.promptFile,
              stdinText: stdinState.text,
            }),
        });
        const { sessionId, linkWorkspaceId } = parseCliSessionTarget(rawSessionId);
        const rustTarget = await resolveRustLocalControlTarget(options.workspace, {
          linkWorkspaceId,
        });
        if (rustTarget) {
          assertSupportedLocalIpcOptions('session chat', [
            ['--wait', shouldWaitForSessionCompletion(options)],
            ['--attach', Boolean(options.attach?.length)],
            ['--config-option', Boolean(options.configOption?.length)],
          ]);
          const prompt = await readPromptText(options, positionalPrompt, stdinState);
          const mcpServerIds =
            options.mcpServerIds !== undefined
              ? parseCliMcpServerIds(options.mcpServerIds)
              : undefined;
          const response = await chatLocalSessionViaRustIpc(rustTarget, sessionId, prompt, {
            mode: normalizeCliValue(options.mode),
            model: normalizeCliValue(options.model),
            mcpServerIds,
            deliveryMode,
          });
          if (outputMode === 'human') {
            console.log(`${response.userTurnId}\ndelivery: ${response.delivery}`);
          } else {
            printJson(response);
          }
          return;
        }

        const auth = getAuthContextOrThrow();
        const workspace = await resolveWorkspaceForSessionOrThrow(auth, sessionId, {
          workspace: options.workspace,
          linkWorkspaceId,
          reason: 'session-chat',
        });
        const prompt = await readPromptText(options, positionalPrompt, stdinState);

        await withWorkspaceManager(auth, workspace, async (manager) => {
          const dispatchConfig = resolveTurnDispatchConfig({
            mode: options.mode,
            model: options.model,
            configOption: options.configOption,
            mcpServerIds: options.mcpServerIds,
          });
          const shouldWaitForCompletion = shouldWaitForSessionCompletion(options);
          const result =
            shouldWaitForCompletion && deliveryMode !== 'steer'
              ? await sendSessionChatResult(
                  auth,
                  workspace,
                  manager,
                  sessionId,
                  prompt,
                  dispatchConfig,
                  {
                    outputMode: outputMode === 'human' ? 'json' : outputMode,
                    timeoutMs: resolveStructuredOutputTimeoutMs(options.timeout),
                    onEvent: outputMode === 'jsonl' ? (event) => printJson(event) : undefined,
                  },
                  undefined,
                  { deliveryMode },
                  undefined,
                  { paths: options.attach }
                )
              : await sendSessionChatResult(
                  auth,
                  workspace,
                  manager,
                  sessionId,
                  prompt,
                  dispatchConfig,
                  undefined,
                  undefined,
                  { deliveryMode },
                  undefined,
                  { paths: options.attach }
                );
          const completionPromise = result.completionPromise;
          const response = {
            ok: true,
            sessionId: result.sessionId,
            workspaceId: result.workspaceId,
            machineId: result.machineId,
            userTurnId: result.userTurnId,
            ...(result.delivery ? { delivery: result.delivery } : {}),
          };

          if (!shouldWaitForCompletion) {
            if (outputMode === 'human') {
              console.log(
                result.delivery
                  ? `${result.userTurnId}\ndelivery: ${result.delivery}`
                  : result.userTurnId
              );
            } else {
              printJson(response);
            }
            return;
          }

          if (outputMode === 'json') {
            try {
              if (!completionPromise) {
                throw new Error('Missing completion promise for structured session chat output.');
              }
              const completedTurn = await completionPromise;
              printJson({
                ...response,
                turnId: completedTurn.turnId,
                content: completedTurn.content,
                durationMs: completedTurn.durationMs,
              });
            } catch (error) {
              throw buildStructuredWaitError(
                outputMode,
                result.sessionId,
                result.userTurnId,
                error
              );
            }
            return;
          }

          if (outputMode === 'jsonl') {
            try {
              if (!completionPromise) {
                throw new Error('Missing completion promise for structured session chat output.');
              }
              await completionPromise;
            } catch (error) {
              throw buildStructuredWaitError(
                outputMode,
                result.sessionId,
                result.userTurnId,
                error
              );
            }
            return;
          }

          try {
            if (!completionPromise) {
              throw new Error('Missing completion promise for session chat --wait output.');
            }
            const completedTurn = await completionPromise;
            console.log(renderAssistantTurnCompletion(completedTurn.content));
          } catch (error) {
            throw buildStructuredWaitError('json', result.sessionId, result.userTurnId, error);
          }
        });
      });
    }
  );

/** Cancel a Session's running turn through the caller's workspace manager. */
export async function cancelSessionTurn(args: {
  auth: AuthContext;
  workspaceId: WorkspaceId;
  manager: LoroDocumentManager;
  sessionId: SessionId;
  turnId?: string;
  operationCancel?: boolean;
}) {
  const { auth, workspaceId, manager, sessionId } = args;
  await syncWorkspaceMetaForRead(manager, `session.cancel:${sessionId}:meta`);
  const session = await resolveSessionMetaOrThrow(manager, sessionId);
  await assertMachineAccess({
    auth,
    workspaceId,
    machineId: session.machineId,
    requester: resolveSessionRequester(auth),
    localProjectId: session.project?.kind === 'local' ? session.project.localProjectId : undefined,
  });
  const expectedTurnId = normalizeCliValue(args.turnId);
  const machine = await manager.repo.getDocMeta(getMachineRoomId(session.machineId));
  const { localHost } = await resolveDaemonTarget({
    auth,
    workspaceId,
    machineId: session.machineId,
    manager,
  });

  const alreadyStoppedIfMismatched = (activeTurnId: string | undefined) => {
    if (!activeTurnId) {
      return { ok: true as const, sessionId, alreadyStopped: true as const };
    }
    if (expectedTurnId && activeTurnId !== expectedTurnId) {
      return {
        ok: true as const,
        sessionId,
        alreadyStopped: true as const,
        expectedTurnId,
        activeTurnId,
      };
    }
    return undefined;
  };

  const resolveTurnIdFromSessionDoc = async (): Promise<string | undefined> => {
    await syncDocForRead(manager, getSessionRoomId(sessionId), `session.cancel:${sessionId}:doc`);
    return await resolveRunningAssistantTurnId(manager, sessionId);
  };

  const isTargetDaemonOfflineError = (error: unknown): boolean =>
    error instanceof MachineOfflineError ||
    (error instanceof LocalDaemonAvailabilityError && error.code === 'DAEMON_NOT_RUNNING');

  const confirmAlreadyStoppedFromSyncedHistory = async (originalError: unknown) => {
    // Already-stopped cancellation stays idempotent even when the daemon is offline.
    // Only trust synced session history here; never mistake an unsynced empty cache for stopped.
    let syncedTurnId: string | undefined;
    try {
      syncedTurnId = await resolveTurnIdFromSessionDoc();
    } catch {
      throw originalError;
    }
    const stopped = alreadyStoppedIfMismatched(syncedTurnId);
    if (stopped) return stopped;
    throw originalError;
  };

  const ensureOnlineOrAlreadyStopped = async () => {
    try {
      await ensureTargetMachineNotOffline({
        auth,
        workspaceId,
        machineId: session.machineId,
        manager,
      });
      return undefined;
    } catch (error) {
      if (isTargetDaemonOfflineError(error)) {
        return await confirmAlreadyStoppedFromSyncedHistory(error);
      }
      throw error;
    }
  };

  const isLiveStatusUnreachable = (live: SessionLiveStatusResponse | null): boolean =>
    !live ||
    (!live.success &&
      (live.error === 'e2ee_query_failed: Encrypted machine request timed out.' ||
        live.error.startsWith('timeout:') ||
        live.error === 'machine_rpc_unavailable' ||
        live.error.startsWith('machine_rpc_unavailable:')));

  const resolveTurnIdFromLiveResponse = async (live: SessionLiveStatusResponse | null) => {
    if (!live || !live.success) {
      const failure = new Error(
        live?.error ?? `Machine ${session.machineId} did not answer the live-status request.`
      );
      if (isLiveStatusUnreachable(live)) {
        return {
          kind: 'stopped' as const,
          result: await confirmAlreadyStoppedFromSyncedHistory(failure),
        };
      }
      throw failure;
    }
    if (live.activeTurnId) {
      const stopped = alreadyStoppedIfMismatched(live.activeTurnId);
      return stopped
        ? { kind: 'stopped' as const, result: stopped }
        : { kind: 'turn' as const, turnId: live.activeTurnId };
    }
    // No active turn id reported (including `unknown`): check synced history so dead
    // unfinished assistant turns left by a crash/restart still reach `closeDeadAssistantTurn`.
    const fallbackTurnId = await resolveTurnIdFromSessionDoc();
    const stopped = alreadyStoppedIfMismatched(fallbackTurnId);
    return stopped
      ? { kind: 'stopped' as const, result: stopped }
      : { kind: 'turn' as const, turnId: fallbackTurnId! };
  };

  const inboxCancel = getSessionCancelProtocolFields(
    machine?.meta,
    uuidV4(),
    !args.operationCancel
  );
  const supportsLiveActiveTurn = machineSupportsProtocolCapability(
    machine?.meta as MachineMeta | undefined,
    MACHINE_PROTOCOL_CAPABILITIES.sessionLiveActiveTurn
  );

  let response: ReturnType<typeof extractCancelResponse> | null;
  if (session.machineId === auth.machineId) {
    let turnId: string;
    if (localHost?.readActiveTurnId) {
      let activeTurnId = localHost.readActiveTurnId(sessionId)?.trim();
      if (!activeTurnId && localHost.readLiveStatus) {
        const live = await localHost.readLiveStatus(sessionId, false, true);
        if (live.success && live.activeTurnId) {
          activeTurnId = live.activeTurnId;
        }
      }
      if (!activeTurnId) {
        activeTurnId = await resolveTurnIdFromSessionDoc();
      }
      const stopped = alreadyStoppedIfMismatched(activeTurnId);
      if (stopped) return stopped;
      turnId = activeTurnId!;
    } else {
      const offlineStopped = await ensureOnlineOrAlreadyStopped();
      if (offlineStopped) return offlineStopped;
      if (supportsLiveActiveTurn) {
        const rawLive = await localMachineRpc(
          {
            machineId: auth.machineId,
            workspaceId,
            method: 'session/live-status',
            params: { sessionId, includeActiveTurnId: true },
          },
          { timeoutMs: 10_000 }
        );
        const parsedLive = SessionLiveStatusResponseSchema.safeParse(rawLive);
        if (!parsedLive.success) {
          throw new Error(
            `Invalid session/live-status response from local CLI daemon for ${sessionId}.`
          );
        }
        const resolved = await resolveTurnIdFromLiveResponse(parsedLive.data);
        if (resolved.kind === 'stopped') return resolved.result;
        turnId = resolved.turnId;
      } else {
        const docTurnId = await resolveTurnIdFromSessionDoc();
        const stopped = alreadyStoppedIfMismatched(docTurnId);
        if (stopped) return stopped;
        turnId = docTurnId!;
      }
    }
    response = extractCancelResponse(
      await dispatchLocalControl({
        type: 'session/cancel',
        sessionId,
        machineId: auth.machineId,
        workspaceId,
        turnId,
        ...inboxCancel,
      })
    );
  } else {
    const offlineStopped = await ensureOnlineOrAlreadyStopped();
    if (offlineStopped) return offlineStopped;

    if (supportsLiveActiveTurn) {
      const outcome = await withMachineRpcClient(
        { auth, workspaceId, control: { session, manager }, machineId: session.machineId },
        async (client) => {
          const live = await client.requestSessionLiveStatus({
            sessionId,
            timeoutMs: 10_000,
            includeActiveTurnId: true,
          });
          const resolved = await resolveTurnIdFromLiveResponse(live);
          if (resolved.kind === 'stopped') {
            return resolved;
          }
          const cancelResponse = await client.requestSessionCancel({
            sessionId,
            turnId: resolved.turnId,
            timeoutMs: 10_000,
            ...inboxCancel,
          });
          return { kind: 'cancel' as const, response: cancelResponse };
        }
      );
      if (outcome.kind === 'stopped') return outcome.result;
      response = outcome.response;
    } else {
      const docTurnId = await resolveTurnIdFromSessionDoc();
      const stopped = alreadyStoppedIfMismatched(docTurnId);
      if (stopped) return stopped;
      response = await withMachineRpcClient(
        { auth, workspaceId, control: { session, manager }, machineId: session.machineId },
        async (client) =>
          await client.requestSessionCancel({
            sessionId,
            turnId: docTurnId!,
            timeoutMs: 10_000,
            ...inboxCancel,
          })
      );
    }
  }

  if (!response) {
    throw new Error(`Machine ${session.machineId} did not answer the cancel request.`);
  }

  if (!response.success) {
    throw new Error(response.error ?? `Failed to cancel ${sessionId}.`);
  }

  return { ok: true as const, sessionId, response };
}

const sessionCancelCommand = new Command('cancel')
  .description('Cancel the current running turn for a session')
  .option('--workspace <selector>', 'Target workspace id, slug, or name')
  .option('--turn-id <turnId>', 'Cancel only when this exact assistant turn is active')
  .addOption(new Option('--operation-cancel', 'Internal accepted-task cancellation').hideHelp())
  .option('--json', 'Print JSON output')
  .option('--debug', 'Enable debug output')
  .argument('[sessionId]', 'Session ID; falls back to LODY_SESSION_ID')
  .action(
    async (
      sessionIdArg: string | undefined,
      options: CommonOptions & { turnId?: string; operationCancel?: boolean }
    ) => {
      await runSessionCommand(options, async () => {
        const sessionId = (normalizeCliValue(sessionIdArg) ??
          normalizeCliValue(process.env.LODY_SESSION_ID)) as SessionId | undefined;
        if (!sessionId) {
          throw new Error('Missing session ID. Pass one explicitly or set LODY_SESSION_ID.');
        }
        const rustTarget = await resolveRustLocalControlTarget(options.workspace);
        if (rustTarget) {
          const result = await cancelLocalSessionViaRustIpc(rustTarget, sessionId, {
            turnId: options.turnId,
          });
          if (options.json) {
            printJson(result);
          } else if (result.response) {
            console.log(`Cancelled ${sessionId}`);
          } else if (result.expectedTurnId) {
            console.log(
              `Target turn ${result.expectedTurnId} is no longer active in ${sessionId}.`
            );
          } else {
            console.log(`Session ${sessionId} has no active turn.`);
          }
          return;
        }
        const auth = getAuthContextOrThrow();

        const workspace = await resolveWorkspaceForSessionOrThrow(
          auth,
          sessionId,
          options.workspace
        );
        const result = await withWorkspaceManager(auth, workspace, (manager) =>
          cancelSessionTurn({
            auth,
            workspaceId: workspace.id as WorkspaceId,
            manager,
            sessionId,
            turnId: options.turnId,
            operationCancel: options.operationCancel,
          })
        );
        if (options.json) {
          printJson(result);
        } else if ('response' in result && result.response) {
          console.log(`Cancelled ${sessionId}`);
        } else if ('expectedTurnId' in result && result.expectedTurnId) {
          console.log(`Target turn ${result.expectedTurnId} is no longer active in ${sessionId}.`);
        } else {
          console.log(`Session ${sessionId} has no active turn.`);
        }
      });
    }
  );

const sessionListCommand = new Command('list')
  .description('List sessions in a workspace')
  .option('--workspace <selector>', 'Target workspace id, slug, or name')
  .option('--archived', 'Only include archived sessions')
  .option('--all', 'Include active and archived sessions')
  .option('--opened-by <sessionId>', 'Only include sessions opened by this session id')
  .option('--opened-by-current', 'Only include sessions opened by LODY_SESSION_ID')
  .option('--query <text>', 'Filter session titles or ids')
  .option('--machine-id <id>', 'Filter by machine id')
  .option('--agent-config-id <id>', 'Filter by Agent configuration id')
  .option('--agent-role-id <id>', 'Filter by Agent Role creation provenance')
  .option('--limit <count>', 'Maximum number of sessions to print', parsePositiveIntOption)
  .option('--offline', 'Read the local cache without syncing first')
  .option('--json', 'Print JSON output')
  .option('--debug', 'Enable debug output')
  .action(async (options: ListOptions) => {
    await runSessionCommand(options, async () => {
      if (options.openedBy && options.openedByCurrent === true) {
        throw new Error('Pass either --opened-by or --opened-by-current, not both.');
      }
      const openedBySessionId = (normalizeCliValue(options.openedBy) ??
        (options.openedByCurrent === true
          ? normalizeCliValue(process.env.LODY_SESSION_ID)
          : undefined)) as SessionId | undefined;
      if (options.openedByCurrent === true && !openedBySessionId) {
        throw new Error('No current session is available for --opened-by-current.');
      }
      const rustTarget = await resolveRustLocalControlTarget(options.workspace);
      if (rustTarget) {
        const { workspaceId, sessions } = await listLocalSessionsViaRustIpc(rustTarget, {
          archived: options.archived,
          all: options.all,
          query: options.query,
          machineId: options.machineId,
          agentConfigId: options.agentConfigId,
          agentRoleId: options.agentRoleId,
          openedBySessionId,
          limit: options.limit,
        });
        if (options.json) {
          printJson({
            ok: true,
            workspaceId,
            sessions,
          });
          return;
        }
        printHumanSessionList(sessions);
        return;
      }
      const auth = getAuthContextOrThrow();
      const workspace = await resolveWorkspaceOrThrow(auth, options.workspace, {
        offline: options.offline,
      });

      await withWorkspaceManager(
        auth,
        workspace,
        async (manager) => {
          if (options.offline !== true) {
            await syncWorkspaceMetaForRead(manager, `session.list:${workspace.id}`);
          }
          const sessions = sortSessionMetas(
            filterSessionMetas(await listSessionMetasForWorkspace(manager), {
              archivedOnly: options.archived,
              includeAll: options.all,
              openedBySessionId,
              ...z.object(SessionDiscoveryFilterShape).parse({
                query: options.query,
                machineId: options.machineId,
                agentConfigId: options.agentConfigId,
                agentRoleId: options.agentRoleId,
              }),
            })
          );
          const limited =
            typeof options.limit === 'number' ? sessions.slice(0, options.limit) : sessions;

          if (options.json) {
            printJson({
              ok: true,
              workspaceId: workspace.id,
              sessions: limited,
            });
            return;
          }

          printHumanSessionList(limited);
        },
        { offline: options.offline }
      );
    });
  });

const sessionObserveCommand = new Command('observe')
  .description(
    'Observe persisted Session state without executing or marking messages read (Cloud CLI)'
  )
  .option('--workspace <selector>', 'Target workspace id, slug, or name')
  .option('--all', 'Observe the selected Workspace catalog and active Sessions')
  .option('--follow', 'Keep observing subsequent turns; requires --jsonl')
  .option('--json', 'Print the current snapshot as JSON')
  .option('--jsonl', 'Print versioned JSON Lines events')
  .option('--debug', 'Enable debug output')
  .argument('[sessionId]', 'Session ID; falls back to LODY_SESSION_ID outside --all')
  .action(
    async (
      sessionIdArg: string | undefined,
      options: CommonOptions & { follow?: boolean; all?: boolean }
    ) => {
      await runSessionCommand(options, async () => {
        const selection = resolveObserveSelection(
          sessionIdArg,
          options,
          process.env.LODY_SESSION_ID
        );
        const auth = getAuthContextOrThrow();
        const sessionId = selection.sessionId;
        const workspace = selection.all
          ? selectWorkspaceSummary(await listWorkspacesForToken(auth.token), options.workspace)
          : await resolveWorkspaceForSessionOrThrow(auth, sessionId as SessionId, {
              workspace: options.workspace,
              reason: `session.observe.resolve:${sessionId}`,
            });
        await withWorkspaceManager(auth, workspace, async (manager) => {
          await syncWorkspaceMetaForRead(manager, 'session.observe:meta');
          const stop = new AbortController();
          let resolveStopped = () => {};
          const stopped = new Promise<void>((resolve) => {
            resolveStopped = resolve;
          });
          let failure: unknown;
          const stopObserving = () => {
            stop.abort();
            resolveStopped();
          };
          const fail = (error: unknown) => {
            if (!stop.signal.aborted) {
              failure = error;
              stopObserving();
            }
          };
          const write = createSessionObserveWriter({
            output: process.stdout,
            workspaceId: workspace.id as WorkspaceId,
            streamId: uuidV4(),
            now: getServerNow,
            signal: stop.signal,
          });
          const emit = options.jsonl ? write : async () => {};
          const attempt = <T>(run: () => Promise<T>) =>
            Effect.tryPromise({ try: run, catch: (error) => error });
          await Effect.runPromise(
            Effect.scoped(
              Effect.gen(function* () {
                yield* Effect.acquireRelease(
                  Effect.sync(() => {
                    process.once('SIGINT', stopObserving);
                    process.once('SIGTERM', stopObserving);
                  }),
                  () =>
                    Effect.sync(() => {
                      process.off('SIGINT', stopObserving);
                      process.off('SIGTERM', stopObserving);
                    })
                );
                if (selection.all) {
                  const observeLogger = getLogger('session');
                  const reader = new WorkspaceSessionObserver({
                    listMetas: () => listSessionMetasForWorkspace(manager),
                    async readMeta(id) {
                      const raw = await manager.repo.getDocMeta(getSessionRoomId(id));
                      if (isLoroRepoDocDeleted(raw)) return null;
                      if (!raw?.meta) throw new Error(`Session metadata is unavailable: ${id}`);
                      return raw.meta as SessionMeta;
                    },
                    open: (id, onEvent, onError) =>
                      acquireSessionObservation({
                        manager,
                        sessionId: id,
                        signal: stop.signal,
                        emit: onEvent,
                        onError,
                      }),
                    emit,
                    onError: fail,
                    onSessionError: (id, error, retry) => {
                      const action = retry
                        ? `${retry.rateLimited ? 'rate limited' : 'sync failed'}, retrying in ${Math.round(retry.retryInMs / 1000)}s`
                        : 'reader cleanup failed';
                      observeLogger.warn(
                        `[session.observe] [${id}] ${action}: ${formatErrorMessage(error)}`
                      );
                    },
                    follow: options.follow === true,
                  });
                  yield* Effect.acquireRelease(Effect.succeed(reader), (owned) =>
                    Effect.promise(() => owned.close())
                  );
                  yield* Effect.acquireRelease(
                    Effect.sync(() =>
                      manager.repo.watch(
                        (event) => {
                          if (event.kind === 'doc-metadata') {
                            const id = getSessionIdFromRoomId(event.docId);
                            if (id) reader.refresh(id);
                          }
                        },
                        { kinds: ['doc-metadata'] }
                      )
                    ),
                    (watch) => Effect.sync(() => watch.unsubscribe())
                  );
                  yield* Effect.acquireRelease(
                    Effect.sync(() => manager.onMetaRoomSynced(() => reader.refresh())),
                    (unsubscribe) => Effect.sync(unsubscribe)
                  );
                  yield* attempt(() => reader.start());
                  if (!options.jsonl) {
                    if (options.json)
                      printJson({
                        ok: true,
                        version: 1,
                        workspaceId: workspace.id,
                        sessions: reader.current,
                      });
                    else
                      for (const session of reader.current)
                        console.log(
                          `${session.sessionId}\t${session.state}\t${session.title ?? ''}`
                        );
                  }
                  if (options.follow) yield* Effect.promise(() => stopped);
                } else {
                  if (!sessionId) throw new Error('Missing Session ID.');
                  const handle = yield* Effect.acquireRelease(
                    attempt(() =>
                      acquireSessionObservation({
                        manager,
                        sessionId,
                        signal: stop.signal,
                        emit,
                        onError: fail,
                        onRemoved: resolveStopped,
                      })
                    ),
                    (owned) =>
                      Effect.promise(async () => {
                        await owned?.close();
                      })
                  );
                  if (!handle) return;
                  const { observer } = handle;
                  yield* Effect.acquireRelease(
                    Effect.sync(() =>
                      manager.repo.watch(
                        (event) => {
                          if (
                            event.kind === 'doc-metadata' &&
                            event.docId === getSessionRoomId(sessionId)
                          )
                            observer.refresh();
                        },
                        { kinds: ['doc-metadata'] }
                      )
                    ),
                    (watch) => Effect.sync(() => watch.unsubscribe())
                  );
                  observer.refresh();
                  yield* attempt(() => observer.flush());
                  if (observer.current) {
                    if (options.jsonl) yield* attempt(() => write({ type: 'ready', sessionId }));
                    else if (options.json)
                      printJson({
                        ok: true,
                        version: 1,
                        workspaceId: workspace.id,
                        session: observer.current,
                      });
                    else
                      console.log(
                        `${sessionId}\t${observer.current.state}\t${observer.current.latestTurn?.state ?? '-'}\t${observer.current.title ?? ''}`
                      );
                    if (options.follow) yield* Effect.promise(() => stopped);
                  }
                }
                if (failure) yield* Effect.fail(failure);
              })
            )
          );
        });
      });
    }
  );

async function readCliTranscript(
  sessionId: SessionId,
  linkWorkspaceId: string | undefined,
  options: HistoryOptions
) {
  if (options.all && options.limit !== undefined)
    throw new Error('Pass either --limit or --all, not both.');
  const selection = options.all
    ? { all: true as const }
    : { limit: options.limit ?? DEFAULT_SESSION_HISTORY_LIMIT };
  const range = { ...selection, reverse: options.reverse };
  const rustTarget = await resolveRustLocalControlTarget(options.workspace, { linkWorkspaceId });
  if (rustTarget) return historyLocalSessionViaRustIpc(rustTarget, sessionId, range);

  const auth = getAuthContextOrThrow();
  const workspace = await resolveWorkspaceForSessionOrThrow(auth, sessionId, {
    workspace: options.workspace,
    linkWorkspaceId,
    offline: options.offline,
    reason: 'session.history.resolve:' + sessionId,
  });
  return withWorkspaceManager(
    auth,
    workspace,
    async (manager) => {
      await syncSessionReadData(
        manager,
        sessionId,
        options.offline,
        'session.history:' + sessionId
      );
      await resolveSessionMetaOrThrow(manager, sessionId);
      const backend = await openSessionReadPort(manager, sessionId);
      return { workspaceId: workspace.id, ...(await readSessionTranscript(backend, range)) };
    },
    { offline: options.offline }
  );
}

const sessionHistoryCommand = new Command('history')
  .description('Read visible session transcript history')
  .option('--workspace <selector>', 'Target workspace id, slug, or name')
  .option(
    '--limit <count>',
    `Print the latest transcript turns, at most this many (default: ${DEFAULT_SESSION_HISTORY_LIMIT}); JSON reports hasMore, and total for a local Session`,
    parsePositiveIntOption
  )
  .option('--all', 'Include all transcript turns; JSON also reports the total')
  .option('--reverse', 'Print newest transcript turns first')
  .option('--offline', 'Read the local cache without syncing first')
  .option('--json', 'Print JSON output')
  .option('--jsonl', 'Print JSON Lines output')
  .option('--debug', 'Enable debug output')
  .argument('[sessionId]', 'Session ID; falls back to LODY_SESSION_ID')
  .action(async (sessionIdArg: string | undefined, options: HistoryOptions) => {
    await runSessionCommand(options, async () => {
      const outputMode = resolveStructuredOutputMode(options);
      const { sessionId, linkWorkspaceId } = resolveCliSessionTarget(sessionIdArg);
      const { workspaceId, total, hasMore, entries } = await readCliTranscript(
        sessionId,
        linkWorkspaceId,
        options
      );
      if (outputMode === 'json') {
        printJson({
          ok: true,
          workspaceId,
          sessionId,
          total,
          hasMore,
          returned: entries.length,
          entries,
        });
      } else if (outputMode === 'jsonl') {
        for (const entry of entries) printJson({ workspaceId, sessionId, ...entry });
      } else {
        console.log(renderSessionTranscript(entries));
      }
    });
  });

const sessionShowCommand = new Command('show')
  .description('Show session metadata')
  .option('--workspace <selector>', 'Target workspace id, slug, or name')
  .option('--offline', 'Read the local cache without syncing first')
  .option('--json', 'Print JSON output')
  .option('--debug', 'Enable debug output')
  .argument('[sessionId]', 'Session ID; falls back to LODY_SESSION_ID')
  .action(async (sessionIdArg: string | undefined, options: CommonOptions) => {
    await runSessionCommand(options, async () => {
      const auth = getAuthContextOrThrow();
      const { sessionId, linkWorkspaceId } = resolveCliSessionTarget(sessionIdArg);

      const workspace = await resolveWorkspaceForSessionOrThrow(auth, sessionId, {
        workspace: options.workspace,
        linkWorkspaceId,
        offline: options.offline,
        reason: `session.show.resolve:${sessionId}`,
      });
      await withWorkspaceManager(
        auth,
        workspace,
        async (manager) => {
          await syncSessionReadData(
            manager,
            sessionId,
            options.offline,
            `session.show:${sessionId}`
          );
          const result = await buildSessionShowResult(workspace, manager, sessionId);
          if (options.json) {
            printJson({ ok: true, ...result });
            return;
          }

          printHumanSessionShow(result);
        },
        { offline: options.offline }
      );
    });
  });

const sessionStatusCommand = new Command('status')
  .description('Show current session status')
  .option('--workspace <selector>', 'Target workspace id, slug, or name')
  .option('--offline', 'Read the local cache without syncing first')
  .option('--json', 'Print JSON output')
  .option('--debug', 'Enable debug output')
  .argument('[sessionId]', 'Session ID; falls back to LODY_SESSION_ID')
  .action(async (sessionIdArg: string | undefined, options: CommonOptions) => {
    await runSessionCommand(options, async () => {
      const { sessionId, linkWorkspaceId } = resolveCliSessionTarget(sessionIdArg);
      const rustTarget = await resolveRustLocalControlTarget(options.workspace, {
        linkWorkspaceId,
      });
      if (rustTarget) {
        const result = await statusLocalSessionViaRustIpc(rustTarget, sessionId);
        if (options.json) {
          printJson({ ok: true, ...result });
          return;
        }
        printHumanSessionStatus(result);
        return;
      }

      const auth = getAuthContextOrThrow();

      const workspace = await resolveWorkspaceForSessionOrThrow(auth, sessionId, {
        workspace: options.workspace,
        linkWorkspaceId,
        offline: options.offline,
        reason: `session.status.resolve:${sessionId}`,
      });
      await withWorkspaceManager(
        auth,
        workspace,
        async (manager) => {
          await syncSessionReadData(
            manager,
            sessionId,
            options.offline,
            `session.status:${sessionId}`
          );
          const result = await buildSessionStatusResult(auth, workspace, manager, sessionId);
          if (options.json) {
            printJson({ ok: true, ...result });
            return;
          }

          printHumanSessionStatus(result);
        },
        { offline: options.offline }
      );
    });
  });

const sessionRenameCommand = new Command('rename')
  .description('Rename a session')
  .option('--workspace <selector>', 'Target workspace id, slug, or name')
  .option('--title <title>', 'New session title')
  .option('--json', 'Print JSON output')
  .option('--debug', 'Enable debug output')
  .argument('[sessionId]', 'Session ID; falls back to LODY_SESSION_ID')
  .argument('[title]', 'New session title')
  .action(
    async (
      sessionIdArg: string | undefined,
      titleArg: string | undefined,
      options: RenameOptions
    ) => {
      await runSessionCommand(options, async () => {
        const auth = getAuthContextOrThrow();
        const { sessionId, title } = resolveRenameArgs({
          sessionIdArg,
          titleArg,
          optionTitle: options.title,
          envSessionId: process.env.LODY_SESSION_ID,
        });

        const workspace = await resolveWorkspaceForSessionOrThrow(
          auth,
          sessionId,
          options.workspace
        );
        await withWorkspaceManager(auth, workspace, async (manager) => {
          await syncWorkspaceMetaForRead(manager, `session.rename:${sessionId}:prewrite`);
          await assertSessionManagementAccess({ auth, workspace, manager, sessionId });
          await manager.repo.upsertDocMeta(getSessionRoomId(sessionId), {
            title,
            titleSource: 'user',
          } satisfies Partial<SessionMeta>);
          await ensureWorkspaceMetaSynced(manager, `session.rename:${sessionId}`);

          if (options.json) {
            printJson({ ok: true, sessionId, title });
            return;
          }

          console.log(`Renamed ${sessionId}`);
        });
      });
    }
  );

const sessionArchiveCommand = new Command('archive')
  .description('Archive a session')
  .option('--workspace <selector>', 'Target workspace id, slug, or name')
  .option('--json', 'Print JSON output')
  .option('--debug', 'Enable debug output')
  .argument('[sessionId]', 'Session ID; falls back to LODY_SESSION_ID')
  .action(async (sessionIdArg: string | undefined, options: CommonOptions) => {
    await runSessionCommand(options, async () => {
      const sessionId = (normalizeCliValue(sessionIdArg) ??
        normalizeCliValue(process.env.LODY_SESSION_ID)) as SessionId | undefined;
      if (!sessionId) {
        throw new Error('Missing session ID. Pass one explicitly or set LODY_SESSION_ID.');
      }
      const rustTarget = await resolveRustLocalControlTarget(options.workspace);
      if (rustTarget) {
        const result = await archiveLocalSessionViaRustIpc(rustTarget, sessionId);
        if (options.json) {
          printJson(result);
          return;
        }
        console.log(`Archived ${sessionId}`);
        return;
      }
      const auth = getAuthContextOrThrow();

      const workspace = await resolveWorkspaceForSessionOrThrow(auth, sessionId, {
        workspace: options.workspace,
        reason: `session.archive:${sessionId}:resolve`,
      });
      await withWorkspaceManager(auth, workspace, async (manager) => {
        const childSessionIds = await runSessionOperationWithSyncedMetadata(
          manager,
          sessionId,
          'archive',
          (targetId) =>
            assertSessionManagementAccess({ auth, workspace, manager, sessionId: targetId })
        );

        if (options.json) {
          printJson({ ok: true, sessionId, archivedChildSessionIds: childSessionIds });
          return;
        }

        console.log(`Archived ${sessionId}`);
      });
    });
  });

const sessionRestoreCommand = new Command('restore')
  .description('Restore an archived session')
  .option('--workspace <selector>', 'Target workspace id, slug, or name')
  .option('--json', 'Print JSON output')
  .option('--debug', 'Enable debug output')
  .argument('[sessionId]', 'Session ID; falls back to LODY_SESSION_ID')
  .action(async (sessionIdArg: string | undefined, options: CommonOptions) => {
    await runSessionCommand(options, async () => {
      const auth = getAuthContextOrThrow();
      const sessionId = (normalizeCliValue(sessionIdArg) ??
        normalizeCliValue(process.env.LODY_SESSION_ID)) as SessionId | undefined;
      if (!sessionId) {
        throw new Error('Missing session ID. Pass one explicitly or set LODY_SESSION_ID.');
      }

      const workspace = await resolveWorkspaceForSessionOrThrow(auth, sessionId, {
        workspace: options.workspace,
        reason: `session.restore:${sessionId}:resolve`,
      });
      await withWorkspaceManager(auth, workspace, async (manager) => {
        const childSessionIds = await runSessionOperationWithSyncedMetadata(
          manager,
          sessionId,
          'restore',
          (targetId) =>
            assertSessionManagementAccess({ auth, workspace, manager, sessionId: targetId })
        );

        if (options.json) {
          printJson({ ok: true, sessionId, restoredChildSessionIds: childSessionIds });
          return;
        }

        console.log(`Restored ${sessionId}`);
      });
    });
  });

const sessionDeleteCommand = new Command('delete')
  .description('Permanently delete an archived session')
  .option('--workspace <selector>', 'Target workspace id, slug, or name')
  .option('--json', 'Print JSON output')
  .option('--debug', 'Enable debug output')
  .argument('[sessionId]', 'Archived session ID to permanently delete')
  .action(async (sessionIdArg: string | undefined, options: CommonOptions) => {
    await runSessionCommand(options, async () => {
      if (normalizeCliValue(process.env.LODY_SESSION_ID)) {
        throw new Error(
          'Permanent deletion is not allowed inside an agent session. Use `lody session archive` instead.'
        );
      }
      const auth = getAuthContextOrThrow();
      const sessionId = normalizeCliValue(sessionIdArg) as SessionId | undefined;
      if (!sessionId) {
        throw new Error('Missing session ID. Pass the archived session ID explicitly.');
      }

      const workspace = await resolveWorkspaceForSessionOrThrow(auth, sessionId, {
        workspace: options.workspace,
        reason: `session.delete:${sessionId}:resolve`,
      });
      await withWorkspaceManager(auth, workspace, async (manager) => {
        let phaseWorkspaceRole: string | null = null;
        const refreshPhaseRole = async () => {
          if (manager.isEncryptedWorkspace()) {
            phaseWorkspaceRole = await manager.getVerifiedEncryptedMemberRole();
            return;
          }
          try {
            const freshWorkspaces = await listWorkspacesForToken(auth.token);
            phaseWorkspaceRole =
              freshWorkspaces.find((entry) => entry.id === workspace.id)?.role ?? null;
          } catch {
            phaseWorkspaceRole = null;
          }
        };
        const childSessionIds = await runSessionOperationWithSyncedMetadata(
          manager,
          sessionId,
          'delete',
          async (targetId) => {
            await assertCliSessionDeleteTargetAccess({
              manager: manager.isEncryptedWorkspace()
                ? {
                    repo: manager.repo,
                    isEncryptedWorkspace: () => true,
                    getVerifiedEncryptedMemberRole: async () =>
                      phaseWorkspaceRole as 'owner' | 'admin' | 'member' | 'guest' | null,
                  }
                : manager,
              targetId,
              currentUserId: auth.userId,
              workspaceRole: phaseWorkspaceRole,
              assertManagementAccess: (id) =>
                assertSessionManagementAccess({
                  auth,
                  workspace,
                  manager,
                  sessionId: id,
                }),
            });
          },
          { onBeforePhase: refreshPhaseRole }
        );

        if (options.json) {
          printJson({ ok: true, sessionId, deletedChildSessionIds: childSessionIds });
          return;
        }

        console.log(`Deleted ${sessionId}`);
      });
    });
  });

export const sessionCommand = new Command('session')
  .description('Manage sessions without the web UI')
  .addCommand(sessionCreateCommand)
  .addCommand(sessionChatCommand)
  .addCommand(sessionInboxCommand)
  .addCommand(sessionCancelCommand)
  .addCommand(sessionListCommand)
  .addCommand(sessionHistoryCommand)
  .addCommand(sessionObserveCommand)
  .addCommand(sessionShowCommand)
  .addCommand(sessionStatusCommand)
  .addCommand(sessionRenameCommand)
  .addCommand(sessionArchiveCommand)
  .addCommand(sessionRestoreCommand)
  .addCommand(sessionDeleteCommand);

export type SessionDocReadAuthorityContext = {
  auth: Pick<AuthContext, 'userId' | 'machineId'>;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  requesterUserId: string;
};

async function resolveDaemonTargetOrThrow(args: {
  auth: Pick<AuthContext, 'userId' | 'machineId'>;
  manager: LoroDocumentManager;
  workspaceId: WorkspaceId;
  machineId: MachineId;
  requesterUserId: string;
}): Promise<DaemonTargetResolution> {
  const resolved = await resolveDaemonTarget(args);
  if (resolved.authority === 'denied') {
    throw new Error(`Machine access denied for ${args.machineId}: workspace_access_revoked`);
  }
  return resolved;
}

async function syncSessionDocUnlessLocalDaemon(args: {
  manager: LoroDocumentManager;
  sessionId: SessionId;
  reason: string;
  authorityContext?: SessionDocReadAuthorityContext;
}): Promise<DaemonTargetResolution> {
  if (!args.authorityContext) {
    await syncDocForRead(args.manager, getSessionRoomId(args.sessionId), args.reason);
    return {
      sameReplica: false,
      isLocalEnvironment: false,
      authority: 'remote-or-unverified',
      nativeOwnerAccess: undefined,
    };
  }
  const resolved = await resolveDaemonTargetOrThrow({
    auth: args.authorityContext.auth,
    manager: args.manager,
    workspaceId: args.authorityContext.workspaceId,
    machineId: args.authorityContext.machineId,
    requesterUserId: args.authorityContext.requesterUserId,
  });
  if (resolved.authority !== 'local-daemon') {
    await syncDocForRead(args.manager, getSessionRoomId(args.sessionId), args.reason);
  }
  return resolved;
}

export async function readSessionMcpIdsForAuthoring(
  manager: LoroDocumentManager,
  sessionId: SessionId,
  explicitIds?: readonly string[],
  authorityContext?: SessionDocReadAuthorityContext
): Promise<string[]> {
  if (explicitIds !== undefined) return [...explicitIds];
  await syncSessionDocUnlessLocalDaemon({
    manager,
    sessionId,
    reason: 'session-mcp-selection',
    authorityContext,
  });
  const doc = await manager.getOrCreateSessionDoc(sessionId);
  const backend = await createSessionBackend(doc, await doc.getMetaState());
  return (
    resolveSessionConversationConfig(await readSessionHistoryMetadata(backend.history))
      .mcpServerIds ?? []
  );
}

export async function readSessionEffectiveAgentRoleId(
  manager: LoroDocumentManager,
  target: Pick<SessionMeta, 'id' | 'agentRoleId'>,
  authorityContext?: SessionDocReadAuthorityContext
): Promise<string | undefined> {
  await syncSessionDocUnlessLocalDaemon({
    manager,
    sessionId: target.id,
    reason: 'session-role-check',
    authorityContext,
  });
  const doc = await manager.getOrCreateSessionDoc(target.id);
  const backend = await createSessionBackend(doc, await doc.getMetaState());
  const history = await readSessionHistoryMetadata(backend.history);
  const queue =
    typeof backend.getMessageQueue === 'function' ? await backend.getMessageQueue() : [];
  const conversationConfig = resolveSessionConversationConfig(history, queue);
  if (conversationConfig.agentRoleId !== undefined) {
    return conversationConfig.agentRoleId ?? undefined;
  }
  const metaRoleId = target.agentRoleId?.trim();
  return metaRoleId || undefined;
}
