import { leaseMetaPeer, destroyWorkspaceRepo } from '@lody/shared/meta-peer-lease';
import { cliStreamsHost } from '@/utils/streams-attribution';
import { streamsClientHeader } from '@lody/shared/streams-attribution';
import type { PluginRuntime } from '../../plugins/plugin-runtime';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ActivePluginBusinessKey,
  SessionCreateReceipts,
  type CreateScope,
} from '../../plugins/session-create-receipts';
import { isNativeMigrationDeferred } from '@lody/shared/native-legacy-backlog';
import { createHistoryWriter } from '@lody/shared/history-writer';
import { createSessionControlPlaneMirror } from '@lody/shared/session-control-plane';
import { isNativeFlockDocId, isNativeSessionDocId } from '@lody/shared/native-workspace-meta-ipc';
import { Cause, Effect, Semaphore } from 'effect';
import { isDeepStrictEqual } from 'node:util';
import { reportIfLoroMemoryLimit } from './wasm-memory-recovery';
import type { CliE2eeWorkspaceLegacy } from '../e2ee/workspace-legacy';
import { projectRunMetaPatch } from '@/session/project-run-state';
import type { LodyRateLimitsCapability } from 'acp-extension-core';
import { terminalNotificationSchema, type TerminalNotification } from '@lody/shared/notifications';
import { createSessionAgentWrites, type SessionAgentWrites } from './session-agent-writes';
import { WorkspaceCatalogSyncLegacy } from './workspace-catalog-sync-legacy';
import {
  createSessionBackend,
  disposeSessionBackend,
  queueSourceFingerprint,
} from '@/session/session-backend';
import { getLoroSessionHistoryStreamId } from '@lody/shared';
import {
  nativeNamespaceRemote,
  pullNativeRooms,
  type NativeRoostRepoClient,
} from '@lody/shared/node/native-repo';
import {
  createNativeRoostSessionServices,
  guardRemoteEncryptedNativeRoostServices,
  RepoRoostNativeClient,
} from '@/session/roost-native-repo-adapter';
import {
  acquireRoostStreamsSyncOwner,
  defaultRoostDatabasePath,
} from '@/session/roost-node-session';
import { loadRoostOwnerLegacy } from '@/session/roost-writer-identity';
import {
  createRoostSessionBackendFactory,
  type RoostSessionBackendServices,
} from '@/session/roost-session-backend';
import { RoostRemoteReadSyncLegacy } from '@/session/roost-remote-read-sync';
import {
  RoostStreamsSyncLegacy,
  isRoostHandleReleaseUnconfirmed,
  pendingRoostHandleRelease,
  type RoostStreamsSyncAuth,
} from '@/session/roost-streams-sync';
import type {
  SessionBackend,
  SessionBackendFactory,
  SessionHistoryReadPort,
} from '@/session/session-backend';
import { readLatestTurn, type SessionDataChangeListener } from '@lody/shared/session-data';
import { isContainer, type LoroDoc, type LoroList, type LoroMap } from 'loro-crdt';
import {
  ACPSessionId,
  AgentConfigCliType,
  AgentType,
  CliType,
  collectOnlineMachineIdsFromPresence,
  computeActivityWatermarkPatch,
  type ComputeActivityWatermarkPatchOptions,
  SessionControlPlaneMirror,
  SessionControlPlaneState,
  SessionStatusFactory,
  SessionId,
  WorkspaceId,
  getLoroStreamIdForDocId,
  getSessionRoomId,
  getSessionIdFromRoomId,
  SESSION_DOC_PREFIX,
  AgentConfigId,
  AutoRegisteredBuiltinAgentType,
  MachineId,
  ManagedBuiltinAgentType,
  SessionHistoryInput,
  isCodeCollabFileIndexFlockDocId,
  isCodeCollabFileIndexSignalFlockDocId,
  CODE_COLLAB_FILE_INDEX_FLOCK_TTL_MS,
  SessionMeta,
  resolveSessionHistoryBackendKind,
  type SessionHistoryBackendKind,
  type SessionQueuePromotionRecord,
  type SessionSteerOperationRecord,
  SessionDocMeta,
  type SessionPreviewDocState,
  AgentConfigMeta,
  MachineMeta,
  getMachineRoomId,
  machineSupportsE2eeRoostStreams,
  SessionStatus,
  SessionContextWindowUsage,
  type ProjectRef,
  getWorkspaceFlockDocId,
  SessionPlanEntry,
  type SessionExternalHistoryCursorDocState,
  ACP_CAPABILITY_CACHE_VERSION,
  MessageQueueItem,
  readMessageAuthor,
  type MessageQueueItemInput,
  SessionTitleSource,
  getAcpCapabilityCacheKey,
  getReadableAcpCapabilityCacheEntry,
  getServerNow,
  shouldRenewAcpCapabilityFetchTime,
  isAliveDocMetaRecord,
  isLoroRepoDocDeleted,
  hasOwnedInputMarker,
  hasPendingUserTurnActivation,
  NEW_SESSION_HISTORY_BACKEND,
  LEGACY_SESSION_HISTORY_BACKEND,
  getMachineFlockAcpCapabilities,
  getAcpConfigOptionsModelId,
  classifyAcpCapabilityRegression,
  hasEmptyModelSelectOption,
  getAcpConfigOptionStructureKey,
  writeAcpModelConfigOptionsToFlock,
  getMachineFlockProviderSetupCancellations,
  getMachineFlockProviderSetups,
  getMachineFlockDocId,
  parseMachineFlockDocId,
  machineFlockKeys,
  readMachineFlockRowsFromFlock,
  getMachineFlockAgentConfigs,
  isBuiltinAgentType,
  resolveSessionHistoryStatus,
  writeMachineFlockRowToFlock,
  clearProviderRateLimitsFromFlock,
  writeSorbetStoreMirrorToFlock,
  writeMcpReadinessToFlock,
  type SorbetStoreMirror,
  type McpMachineReadiness,
  type MachineFlockWritableFlock,
  type McpServerId,
  type AcpConfigOptionSummary,
  type AcpCommandSummary,
  type AcpAuthMethodSummary,
  type AcpModelControls,
  type SessionGoalAction,
  type AcpCapabilityCacheEntry,
  type SessionForkOperation,
  SessionForkOperationSchema,
  type LodyPresenceStateMap,
  type SessionAcpRuntimeConfigPatch,
  type SessionAcpRuntimeConfigSnapshot,
  isSensitiveAcpConfigOptionId,
  BuiltinRuntimeOverridesSchema,
  CustomAcpLaunchSpecSchema,
  createLoroStreamsWebSocketAuth,
  getLoroStreamsBaseUrl,
  isNativeLoroStreamsWebSocketEnabled,
  LORO_STREAMS_BUCKET_ID,
} from '@lody/shared';
import { LocalLoroDataPlaneServerLegacy } from '@lody/shared/local-loro-data-plane-server';
import { getProcessLocalLoroWriterLegacy } from '@lody/shared/local-loro-writer/legacy';
import { LocalLoroWriterNodeTurn } from '@lody/shared/node/local-loro-writer';
import { v4 as uuidv4 } from 'uuid';
import { getLogger, type Logger } from '@/utils/logger';
import { captureException } from '@/instrument';
import { withSlowOperationWarning } from '@/utils/slow-operation-warning';
import { traceAsync } from '@/utils/trace-span';

import WebSocketOriginal from 'ws';
import {
  LoroRepo,
  RepoDocHandle,
  RepoSyncError,
  RepoWatchHandle,
  ResourceBusyError,
  type RepoSyncReport,
  type TransportConnectionStatus,
  type RepoRoomSubscription,
  type RepoTransportRoomStatus,
} from 'loro-repo';
import {
  createCliPresenceRuntimeLegacy,
  WorkspacePresenceLegacyFailure,
  type CliPresenceRuntimeLegacy,
} from './presence-legacy';
import { CliMachineMonitorRuntime } from './machine-monitor';
import { CliPromptSuggestions } from './prompt-suggestions';
import { SqliteRepoMaintenanceLegacy } from './sqlite-repo-maintenance';
import type { LodyPromptSuggestion } from 'acp-extension-core';
import {
  attachAutoMarkLatestUserHistoryAsRead,
  type AutoMarkLatestUserHistoryAsReadHandle,
} from './history-auto-read';
import { attachSessionModelSummary, latestSessionModelFromReader } from './session-model-summary';

import {
  LoroConnectionRecoveryController,
  type MetaRoomSyncedListener,
  type StreamsOnlineListener,
} from './connection-recovery';
import { MachineFlockSyncCoordinator } from './machine-flock-sync-coordinator';
import {
  createLoroSessionData,
  setFieldTo,
  type LoroSessionData,
  type SessionTurn,
  type SessionTurnRead,
} from '@lody/shared/session-data';
import { sanitizeUrlForLogging } from '@/utils/log-sanitize';
import { resolveProxyAgent } from '@/utils/proxy';
import type { RateLimit } from 'acp-extension-core';
import type { RemoteCursorStore } from '@loro-dev/streams-crdt';
import {
  createCliSqliteRepoStore,
  readDurableUpdate,
  cliMetaPeers,
  getLoroRepoStorageBaseDir,
  hasPersistedCatalogRemoteState,
  createDocumentRemoteCursorStore,
  cliLegacyConfirmedVersions,
  createCliIncompleteRecoveryStore,
  createSqliteRepoMaintenanceStore,
  ProcessDocumentRemoteCursorStore,
  type DocumentCursorScope,
} from './sqlite-repo-store';
import { streamsRoomBinding, type StreamsRoomBinding } from './streams-room-binding';
import { formatErrorMessage } from '@/utils/format-error';
import {
  findSoleMachineAgentConfig,
  deleteLoroRepoMetaAgentConfigIfPresent,
  listLoroRepoMetaAgentConfigs,
  listMergedAgentConfigs,
  readMachineAgentConfigs,
  readMachineBuiltinAgentOptOuts,
  readMergedAgentConfigById,
  upsertMachineAgentConfig,
} from '@/lib/agent-config-machine-flock';
import {
  bindMachineAgentStore,
  getBoundMachineAgentStore,
  openMachineAgentRows,
} from '@/lib/machine-agent-rows';
import { MachineAgentPublishBreaker, type MachineAgentStore } from '@/lib/machine-agent-store';
import { installCliHttpGlobalDispatcher } from '@/utils/http-transport';
import { DocumentReadDeadline } from '@/utils/document-read';
import { createCliStreamsTransport } from './streams-transport';
import { resolveCliLoroStreamsWebSocketEnabled } from '@/platform/presence';

// Cleanup failures can reach MCP and synced history. Project known causes instead
// of copying arbitrary SDK messages, URLs, credentials, or Effect owner state.
const cleanupFailureReasons = (error: unknown): string[] => {
  const reasons = new Set<string>();
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > 8 || seen.has(value)) return;
    seen.add(value);
    if (Cause.isTimeoutError(value)) reasons.add('timed out');
    if (Cause.isCause(value)) {
      for (const reason of value.reasons) {
        if (Cause.isFailReason(reason)) visit(reason.error, depth + 1);
        else if (Cause.isDieReason(reason)) visit(reason.defect, depth + 1);
      }
      return;
    }
    if (!(value instanceof Error)) return;
    const code = (value as { code?: unknown }).code;
    const message = typeof value.message === 'string' ? value.message.trim() : '';
    if (code === 'ENOSPC' || /^disk (?:is )?full[.!]?$/i.test(message)) reasons.add('disk is full');
    else if (code === 'EACCES' || code === 'EPERM') reasons.add('permission denied');
    else if (code === 'EROFS' || code === 'SQLITE_READONLY') reasons.add('storage is read-only');
    else if (code === 'SQLITE_FULL') reasons.add('database storage is full');
    else if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') reasons.add('database is locked');
    else if (code === 'ETIMEDOUT' || /^(?:operation )?(?:timed out|timeout)[.!]?$/i.test(message))
      reasons.add('timed out');
    else if (
      code === 'ECONNRESET' ||
      code === 'ECONNREFUSED' ||
      code === 'ENETUNREACH' ||
      code === 'ENOTFOUND' ||
      code === 'EAI_AGAIN'
    )
      reasons.add('network connection failed');
    if (value instanceof WorkspacePresenceLegacyFailure) visit(value.effectCause, depth + 1);
    if (value instanceof AggregateError) {
      for (const nested of value.errors.slice(0, 16)) visit(nested, depth + 1);
    }
    visit(value.cause, depth + 1);
  };
  visit(error, 0);
  return [...reasons];
};

const isValidDaemonLaunchConfig = (
  config: AgentConfigMeta,
  expectedConfigId: AgentConfigId,
  expectedMachineId: MachineId
): boolean => {
  if (
    config.id !== expectedConfigId ||
    config.machineId !== expectedMachineId ||
    typeof config.agentType !== 'string' ||
    config.agentType.trim().length === 0 ||
    typeof config.env !== 'object' ||
    config.env === null ||
    Array.isArray(config.env) ||
    Object.values(config.env).some((value) => typeof value !== 'string')
  ) {
    return false;
  }

  if (config.cliType === 'custom') {
    return (
      CustomAcpLaunchSpecSchema.safeParse(config.customAcp).success &&
      config.runtimeOverrides === undefined
    );
  }
  if (config.cliType === 'registry') {
    return config.customAcp === undefined && config.runtimeOverrides === undefined;
  }
  if (config.cliType === 'builtin') {
    return (
      config.customAcp === undefined &&
      (config.runtimeOverrides === undefined ||
        BuiltinRuntimeOverridesSchema.safeParse(config.runtimeOverrides).success)
    );
  }
  return false;
};

type GlobalWithOptionalBun = typeof globalThis & { Bun?: unknown };
type GlobalWithWebSocket = { WebSocket: typeof ProxiedWebSocket };

const createLocalLoroDataPlaneServer = (
  repo: LoroRepo,
  workspaceId: WorkspaceId,
  presenceRuntime: CliPresenceRuntimeLegacy,
  machineMonitorRuntime: CliMachineMonitorRuntime,
  promptSuggestions: CliPromptSuggestions
): LocalLoroDataPlaneServerLegacy =>
  new LocalLoroDataPlaneServerLegacy({
    workspaceId,
    resolveDoc: async (docId) => (await repo.openPersistedDoc(docId)).doc,
    resolveFlockDoc: async (flockDocId) => (await repo.openFlockDoc(flockDocId)).flock,
    // The meta room is the repo's internal metaFlock (`repo.getMeta()`).
    // Renderer `upsertDocMeta` writes must land here so the CLI's doc-metadata
    // live monitor + dispatch watcher fire (a detached `openFlockDoc('meta')`
    // would silently swallow every dispatch).
    resolveMetaFlock: async () => repo.getMeta(),
    // Relay only the presence this CLI itself authors, so local-first renderers
    // retain an offline source; online renderers merge it with their independent
    // cloud snapshot, which is what carries every remote origin.
    presenceSource: {
      encodeLocalOrigin: () => presenceRuntime.encodeLocalOriginPresence(),
      subscribeLocalOrigin: (listener) => presenceRuntime.subscribeLocalOriginPresence(listener),
    },
    promptSuggestionSource: {
      encodeAll: () => promptSuggestions.state.encode(),
      subscribe: (listener) => promptSuggestions.state.subscribe(listener),
    },
    machineMonitorSource: {
      apply: (update) => machineMonitorRuntime.applyLocalState(update),
      encodeAll: () => machineMonitorRuntime.encodeLocalState(),
      subscribe: (listener) => machineMonitorRuntime.subscribeLocalState(listener),
    },
    // All workspace lanes share the physical socket writer and host-turn pacer.
    writerLegacy: getProcessLocalLoroWriterLegacy(LocalLoroWriterNodeTurn),
  });

/**
 * Install process-wide diagnostic interceptors for streams-crdt and Loro Streams
 * HTTP calls. Guarded to run at most once per process so that fleet-mode
 * (multiple workspaces) doesn't stack duplicate wrapper layers.
 */
let streamsDiagnosticsInstalled = false;

function installStreamsDiagnostics(): void {
  if (streamsDiagnosticsInstalled) return;
  streamsDiagnosticsInstalled = true;

  // These process-wide hooks cannot infer the emitting workspace. Resolve the
  // current root sink at emission time instead of retaining a workspace logger.
  // Intercept console.error to capture [streams-crdt] / [loro-repo] internal
  // error messages that would otherwise be lost (not routed to the app logger).
  const origConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    if (typeof args[0] === 'string' && args[0].startsWith('[streams-crdt]')) {
      const detail = args.length > 1 ? ` ${JSON.stringify(args[1])}` : '';
      getLogger().debug(`[loro-streams-diag] ${args[0]}${detail}`);
      if (mentionsSqliteBusy(args)) void sqliteLockReporterLegacy.reportBusy('streams-crdt');
      return;
    }
    if (typeof args[0] === 'string' && args[0].startsWith('[loro-repo]')) {
      const detail = args.length > 1 ? ` ${args[1]}` : '';
      getLogger().debug(`[loro-streams-diag] ${args[0]}${detail}`);
      if (mentionsSqliteBusy(args)) void sqliteLockReporterLegacy.reportBusy('loro-repo');
      return;
    }
    origConsoleError.apply(console, args);
  };

  // Instrument fetch to log Loro Streams 404 responses for root cause diagnosis.
  // This helps identify which HTTP operation (bootstrap, create, append, catchup)
  // is returning stream_not_found.
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const response = await origFetch(input, init);
    if (response.status === 404) {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : (input as Request).url;
      if (url.includes('/ds/')) {
        const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
        getLogger().debug(
          `[loro-streams-diag] HTTP 404 from Streams API: ${method} ${sanitizeUrlForLogging(url)}`
        );
      }
    }
    return response;
  };
}

class ProxiedWebSocket extends WebSocketOriginal {
  constructor(url: string | URL, protocols?: string | string[]) {
    const urlString = typeof url === 'string' ? url : url.toString();

    const { agent, proxyUrlRedacted } = resolveProxyAgent(urlString);

    const logger = getLogger('loro:websocket');
    logger.debug(
      `Creating WebSocket url=${sanitizeUrlForLogging(urlString)} proxy=${proxyUrlRedacted ?? 'none'} agentValid=${!!agent}`
    );

    if ((globalThis as GlobalWithOptionalBun).Bun && proxyUrlRedacted) {
      logger.debug(
        'Bun does not support WebSocket proxy yet: https://github.com/oven-sh/bun/issues/14522'
      );
    }

    super(urlString, protocols as ConstructorParameters<typeof WebSocketOriginal>[1], {
      agent,
      ...(Array.isArray(protocols) &&
      protocols.includes('loro-ds-v1') &&
      new URL(urlString).pathname === '/ds/ws'
        ? { headers: { 'X-Loro-Client': streamsClientHeader(cliStreamsHost) } }
        : {}),
      handshakeTimeout: 15000,
      perMessageDeflate: false,
    });
  }
}

(globalThis as unknown as GlobalWithWebSocket).WebSocket = ProxiedWebSocket;

import {
  FlockSyncTimeoutError,
  readTimeoutEnv,
  SYNC_CONFIRMATION_TIMEOUT_MS,
  withTimeout,
} from './timeout-utils';
import { FlockSyncUnavailableError } from './flock-sync-errors';
import { Flock } from '@loro-dev/flock-wasm';
import { ConcurrentQueue } from '../concurrent-queue';
import type { CliSqliteRepoStore } from './sqlite-repo-store';
import type { NativeWorkspaceMeta } from '@lody/shared/node/native-workspace-meta';
import {
  attachNativeCloudWorkspace,
  type NativeCloudWorkspace,
} from '@lody/shared/node/native-cloud-workspace';
import {
  importRustLocalWorkspace,
  openNativeSessionReader,
  openNativeWorkspaceMeta,
  usesNativeWorkspaceMeta,
  writeBackNativeWorkspaceMeta,
} from './native-workspace-meta';
import { mentionsSqliteBusy, sqliteLockReporterLegacy } from './sqlite-lock-diagnostics';
import type { CloudBillingPort, CloudStreamsTokenPort } from '@lody/platform';
import { getCliPlatformKind } from '../cli-platform';
import { recordNativeEvent } from '@lody/shared/node/native-diagnostics';

/**
 * A local SQLite flush that finishes under this budget is routine; only a
 * slower one is worth a record in the default log. Observed healthy flushes sit
 * around 2ms with a tail well under 50ms.
 */
const LORO_REPO_FLUSH_SLOW_LOG_MS = 200;

type AcpModeSummary = {
  id: string;
  name: string;
  description?: string;
};

type AcpModelSummary = {
  modelId: string;
  name?: string;
  description?: string;
};

/**
 * Machines with a fresh heartbeat, plus whether the presence room is joined now.
 * Absence from `online` means offline only when `synced`; otherwise it is unknown.
 */
export type MachinePresenceView = {
  readonly online: ReadonlySet<MachineId>;
  readonly synced: boolean;
};

export interface LoroDocumentManagerOptions {
  repo: LoroRepo;
  workspaceId: WorkspaceId;
  userId: string;
  localMachineId?: MachineId;
  offline?: boolean;
  metaSub: RepoRoomSubscription | null;
  /** Native Workspace Meta: the engine replaces the legacy Meta room. */
  externalMetadata?: boolean;
  logger: Logger;
  initialTransportStatus?: TransportConnectionStatus;
  initialMetaSyncPromise?: Promise<boolean>;
  initialMetaSyncCompleted?: boolean;
  presenceRuntime?: CliPresenceRuntimeLegacy | null;
  machineMonitorRuntime?: CliMachineMonitorRuntime | null;
  promptSuggestions?: CliPromptSuggestions | null;
  localLoroDataPlaneServer?: LocalLoroDataPlaneServerLegacy | null;
  sqliteRepoStore?: CliSqliteRepoStore | null;
  /** LoroDoc Streams cursors for this process; see `DocumentCursorScope`. */
  documentRemoteCursorStore?: RemoteCursorStore | null;
  documentCursorScope?: DocumentCursorScope;
  remoteStreamsAttached?: boolean;
  attachCloudEphemeralSinks?: boolean;
  encryptedWorkspace?: Pick<
    CliE2eeWorkspaceLegacy,
    | 'content'
    | 'bucketId'
    | 'refresh'
    | 'close'
    | 'repositoryDirectory'
    | 'attachmentToken'
    | 'signMachineInput'
    | 'signScheduleDeclaration'
    | 'authorizeMachineTarget'
    | 'authorizeSessionTarget'
    | 'requestFeature'
    | 'resolveVerifiedExecutionOriginal'
    | 'attachNativeEngine'
  > &
    Partial<
      Pick<
        CliE2eeWorkspaceLegacy,
        | 'resolveRoostProvider'
        | 'verifyPermissionResponse'
        | 'subscribeEpochReady'
        | 'stopRpc'
        | 'verifyEncryptedUserPrimary'
        | 'detachNativeEngine'
        | 'status'
        | 'readVerifiedMemberRole'
      >
    >;
  streamsTokens?: CloudStreamsTokenPort | null;
  cloudBilling?: CloudBillingPort | null;
  /** One-shot clients route history to the owner; daemons use installed local factories. */
  sessionHistoryFactory?: SessionBackendFactory;
  /** Daemon-only Roost routing that leaves this machine's execution policies unchanged. */
  ownerHistoryRouter?: SessionBackendFactory;
}

export type LoroRepoPersistReason =
  | 'session-local-base-ref'
  | 'session-fork-prepare'
  | 'session-fork-commit'
  | 'session-fork-rollback'
  | 'session-edit-and-resend-commit'
  | 'session-edit-and-resend-rollback'
  | 'agent-switch-handover';

/**
 * Upper bound for keeping a transient read's room joined while its first sync
 * runs. It exceeds the Streams initial-sync deadline (120 s), so one complete
 * attempt can finish and land in the replica.
 */
export const TRANSIENT_DOC_ROOM_RETAIN_MS = 150_000;

/**
 * The first frame outside the manager in a stack captured synchronously on entry,
 * so a cache-open log names the subsystem that adopted the doc.
 */
function describeDocOpener(stack: string | undefined): string {
  const caller = stack
    ?.split('\n')
    .slice(1)
    .find((frame) => !frame.includes('LoroDocumentManager.'));
  return caller?.trim().replace(/^at /, '') ?? 'unknown';
}

function isOnlyDeferredCleanupError(cause: unknown, expected: WeakSet<Error>): boolean {
  if (cause instanceof Error && expected.has(cause)) return true;
  if (cause instanceof AggregateError) {
    return (
      cause.errors.length > 0 &&
      cause.errors.every((entry) => isOnlyDeferredCleanupError(entry, expected))
    );
  }
  return false;
}

export class LoroDocumentManager {
  pluginRuntime?: () => Promise<PluginRuntime | undefined>;
  async pluginWorkflows() {
    const runtime = await this.pluginRuntime?.();
    if (!runtime) return [];
    const { Registry } = await import('../../plugins/workflow/plugin-registry');
    return runtime.runPromise(Effect.map(Registry, (r) => r.workflow.catalog()));
  }
  workflowSessionAuthority?: (
    pluginId: string,
    installation: string,
    projectId: string,
    roleId: string
  ) => Promise<() => void>;
  async authorizeWorkflowChild(
    sessionId: SessionId,
    principal: string,
    projectId: string | undefined,
    roleId: string | undefined,
    kind: 'acpProviders' | 'mcpServers',
    descriptorId: string
  ) {
    const pluginId = descriptorId.split(':')[1],
      prefix = `plugin-workflow:${pluginId}:`;
    if (
      !this.isEncryptedWorkspace() ||
      !principal.startsWith(prefix) ||
      !this.workflowMachineId ||
      !projectId ||
      !roleId ||
      !pluginId ||
      !existsSync(this.pluginReceiptsPath) ||
      !this.workflowSessionAuthority
    )
      throw Error('Workflow child forbidden');
    const receipts = new SessionCreateReceipts(this.pluginReceiptsPath);
    try {
      if (
        !receipts.matchesScope(sessionId, {
          workspaceId: this.workspaceId,
          callerUserId: principal,
          canonicalTargetKey: JSON.stringify([this.workflowMachineId, projectId]),
          pluginId,
        })
      )
        throw Error('Workflow session receipt mismatch');
      const { pluginInitialRole } = await import('@lody/shared/plugins/machine-rpc');
      if (pluginInitialRole.parse(receipts.initialRole(sessionId)).snapshot.id !== roleId)
        throw Error('Workflow role mismatch');
    } finally {
      receipts.close();
    }
    const check = await this.workflowSessionAuthority(
      pluginId,
      principal.slice(prefix.length),
      projectId,
      roleId
    );
    const role = (await this.pluginWorkflows())
      .find((g) => g.pluginId === pluginId)
      ?.roles.get(roleId);
    if (
      !role ||
      !(kind === 'acpProviders'
        ? role.defaultProvider === descriptorId
        : role.mcpServers.includes(descriptorId))
    )
      throw Error('Workflow child not bound to approved role');
    check();
    return check;
  }
  workflowMachineId?: MachineId;
  async workflowProviders(machineId: MachineId): Promise<AgentConfigMeta[]> {
    if (this.workflowMachineId !== machineId) return [];
    return (await this.pluginWorkflows()).flatMap((g) =>
      [...g.acpProviders.values()].map((p) => ({
        id: p.id as AgentConfigId,
        machineId,
        name: p.title,
        description: p.description,
        cliType: 'builtin' as const,
        agentType: p.managedAgent,
        env: {},
      }))
    );
  }
  async workflowAgentRoles(machineId: MachineId) {
    const { workflowAgentRoles } = await import('../../plugins/workflow/plugin-workflow-harness');
    const rows = await this.pluginWorkflows();
    if (!rows.length) return [];
    return workflowAgentRoles(
      rows,
      machineId,
      this.userId,
      await listMergedAgentConfigs(this.repo, this.workspaceId, [machineId])
    );
  }
  async workflowSkills() {
    const { buildProjectSkill } = await import('@lody/shared');
    return (await this.pluginWorkflows())
      .filter((rows) => rows.skills.size)
      .map((rows) => ({
        scope: 'global' as const,
        dir: `plugin:${rows.pluginId}`,
        truncated: false,
        skills: [...rows.skills.values()].map((s) => ({
          ...buildProjectSkill({
            groupDir: `plugin:${rows.pluginId}`,
            displaySkillDir: s.name,
            markdown: s.markdown,
            relativePath: `skills/${s.name}/SKILL.md`,
            isSymlink: false,
          }),
          id: s.id,
        })),
      }));
  }
  public readonly repo: LoroRepo;
  // A cloud transport can be detached and replaced while this manager's replica
  // remains alive. Keep its repair budget across those adapter generations.
  private readonly incompleteRecoveryScope = {};
  sessions: Map<SessionId, SessionDocument> = new Map();
  /**
   * When each cached Session doc was last handed to a caller. Every opener, not
   * only execution, adopts docs into `sessions`, so idle collection needs this
   * to find docs that no turn ever tracked (see `cachedSessionDocLastAccessMs`).
   */
  private readonly sessionDocLastAccessMs = new Map<SessionId, number>();
  private readonly sessionDocCleanup = new Map<SessionId, Promise<void>>();
  private readonly activeTransientSessionOps = new Set<Promise<unknown>>();
  private readonly cleanupAbortController = new AbortController();
  machine: MachineDocument | null = null;
  private readonly workspaceId: WorkspaceId;
  private readonly userId: string;
  private readonly logger: Logger;
  private readonly localLoroDataPlaneServer: LocalLoroDataPlaneServerLegacy | null;
  private readonly sqliteRepoStore: CliSqliteRepoStore | null;
  private readonly documentRemoteCursorStore: RemoteCursorStore | null;
  private readonly sqliteRepoMaintenance: SqliteRepoMaintenanceLegacy | null;
  private remoteStreamsAttached: boolean;
  private remoteStreamsGeneration: number;
  private machineExistenceWatcher: RepoWatchHandle | null = null;
  private readonly connectionRecovery: LoroConnectionRecoveryController;
  private readonly machineFlockSync: MachineFlockSyncCoordinator;
  /** In-flight `syncFlockDocOrThrow` attempts, keyed by Flock document id. */
  private readonly activeFlockDocSyncs = new Map<
    string,
    { generation: number; promise: Promise<RepoSyncReport> }
  >();
  private detachMachineFlockMetaRoomSyncedListener: (() => void) | null = null;
  private readonly externalMetadata: boolean;
  private localDataPlaneMetaCloudDirty = false;
  private localDataPlaneMetaCloudSyncInFlight: Promise<void> | null = null;
  private initialMetaSyncCompleted = false;
  private readonly initialMetaSyncPromise: Promise<boolean>;
  private presenceRuntime: CliPresenceRuntimeLegacy | null;
  private machineMonitorRuntime: CliMachineMonitorRuntime | null;
  private readonly promptSuggestions: CliPromptSuggestions | null;
  private remoteStreamsTokens: Awaited<
    ReturnType<CliPresenceRuntimeLegacy['createStreamsTokens']>
  > | null = null;
  private remoteStreamsConfig: {
    readonly streamsBaseUrl: string;
    readonly bucketId?: string;
    readonly shardHostSuffix: string | undefined;
    readonly webSocketEnabled: boolean;
    readonly auth: RoostStreamsSyncAuth;
  } | null = null;
  private remoteStreamsStatusUnsubscribe: (() => void) | null = null;
  private remoteTransportOpQueue: Promise<unknown> = Promise.resolve();
  private readonly encryptedWorkspace?: Pick<
    CliE2eeWorkspaceLegacy,
    | 'content'
    | 'bucketId'
    | 'refresh'
    | 'close'
    | 'repositoryDirectory'
    | 'attachmentToken'
    | 'signMachineInput'
    | 'signScheduleDeclaration'
    | 'authorizeMachineTarget'
    | 'authorizeSessionTarget'
    | 'requestFeature'
    | 'resolveVerifiedExecutionOriginal'
  > &
    Partial<
      Pick<
        CliE2eeWorkspaceLegacy,
        | 'resolveRoostProvider'
        | 'verifyPermissionResponse'
        | 'subscribeEpochReady'
        | 'stopRpc'
        | 'verifyEncryptedUserPrimary'
        | 'detachNativeEngine'
        | 'status'
        | 'readVerifiedMemberRole'
      >
    >;
  private readonly streamsTokens: CloudStreamsTokenPort | null;
  public readonly cloudBilling: CloudBillingPort | null;
  private readonly sessionHistoryFactory?: SessionBackendFactory;
  private readonly ownerHistoryRouter?: SessionBackendFactory;
  private catalogSync?: WorkspaceCatalogSyncLegacy;
  private localMachineId?: MachineId;
  private readonly offline: boolean;
  private roostCloudHistoryMachineId?: MachineId;
  private encryptedCommandRoostRemoteReadEnabled = false;
  private encryptedCommandRoostRemoteReadDbPath?: string;
  private roostCloudHistoryDrainBudgetMs = 5_500;
  private roostCloudHistoryDraining?: {
    readonly promise: Promise<Error[]>;
    settled: boolean;
    errors: Error[];
  };
  private unresolvedEncryptedRoostHandleError: Error | undefined;
  private readonly pendingEncryptedRoostReleases = new Set<{
    readonly error: Error;
    readonly settled: Promise<boolean>;
  }>();
  private readonly recordedPendingRoostReleaseSettlements = new WeakSet<Promise<boolean>>();
  private encryptedWorkspaceClosed?: Promise<boolean>;
  private deferredEncryptedRoostDrain?: Promise<boolean>;
  private readonly deferredEncryptedRoostCleanupErrors = new WeakSet<Error>();
  private encryptedRemovalDrainDepth = 0;
  private readonly auxiliaryRoostSyncs = new Set<{
    readonly sync: RoostStreamsSyncLegacy;
    readonly onDetach?: (drainPromise?: Promise<void>) => void;
  }>();
  private readonly roostRemoteReadSubscriptions = new Map<
    SessionId,
    Set<{ readonly listener: SessionDataChangeListener; unsubscribe?: () => void }>
  >();
  private roostCloudHistory?: {
    sync?: RoostStreamsSyncLegacy;
    remoteReadSync?: RoostRemoteReadSyncLegacy;
    draining?: {
      readonly promise: Promise<Error[]>;
      settled: boolean;
      errors: Error[];
    };
    createSync?: () => RoostStreamsSyncLegacy;
    createRemoteReadSync?: () => RoostRemoteReadSyncLegacy;
    pending: Map<SessionId, 'probe' | 'enqueue' | 'remove'>;
    pendingRemotePurges?: Set<SessionId>;
    unsubscribe: () => void;
    unsubscribeOnline?: () => void;
    unsubscribeEpochReady?: () => void;
  };

  getRoostRemoteReadSync(): RoostRemoteReadSyncLegacy | undefined {
    return this.roostCloudHistory?.remoteReadSync;
  }

  async ensureRoostRemoteReadSync(): Promise<RoostRemoteReadSyncLegacy | undefined> {
    if (this.cleaningUp) return undefined;
    if (this.roostCloudHistory?.remoteReadSync) {
      return this.roostCloudHistory.remoteReadSync;
    }
    if (!this.remoteStreamsAttached && this.streamsTokens) {
      await this.attachRemoteStreamsTransport();
    }
    if (this.cleaningUp) return undefined;
    if (this.roostCloudHistory?.remoteReadSync) {
      return this.roostCloudHistory.remoteReadSync;
    }
    const pendingDrain = this.roostCloudHistory?.draining ?? this.roostCloudHistoryDraining;
    if (pendingDrain) {
      await pendingDrain.promise;
    }
    if (this.cleaningUp) return undefined;
    if (!this.roostCloudHistory?.remoteReadSync && this.remoteStreamsAttached) {
      this.startRoostCloudHistory();
    }
    return this.roostCloudHistory?.remoteReadSync;
  }

  isRemoteStreamsAttached(): boolean {
    return this.remoteStreamsAttached;
  }

  getEncryptedRepositoryDirectory(): string | undefined {
    return this.encryptedWorkspace?.repositoryDirectory;
  }

  trackAuxiliaryRoostSync(
    sync: RoostStreamsSyncLegacy,
    onDetach?: (drainPromise?: Promise<void>) => void
  ): () => void {
    if (this.cleaningUp) throw new Error('Workspace document manager is closing');
    const entry = { sync, onDetach };
    this.auxiliaryRoostSyncs.add(entry);
    return () => {
      this.auxiliaryRoostSyncs.delete(entry);
    };
  }

  async resolveEncryptedRoostDirectWriteConfig(): Promise<{
    readonly workspaceId: WorkspaceId;
    readonly streamsBaseUrl: string;
    readonly bucketId: string;
    readonly repositoryDirectory: string;
    readonly shardHostSuffix?: string;
    readonly auth: NonNullable<LoroDocumentManager['remoteStreamsConfig']>['auth'];
    readonly payloadProtection: {
      readonly resolveProvider: (
        sessionId: SessionId
      ) => import('@loro-dev/streams-crdt').PayloadProtectionProvider;
    };
    readonly logger: Logger;
    readonly fetch?: typeof fetch;
    readonly trackSync: (
      sync: RoostStreamsSyncLegacy,
      onDetach?: (drainPromise?: Promise<void>) => void
    ) => () => void;
    readonly reportDrainFailure?: (error: unknown) => void;
  }> {
    if (this.cleaningUp) throw new Error('Workspace document manager is closing');
    if (!this.encryptedWorkspace) {
      throw new Error('Encrypted Roost direct write requires an encrypted workspace');
    }
    if (!this.remoteStreamsAttached && this.streamsTokens) {
      await this.attachRemoteStreamsTransport();
    }
    if (this.cleaningUp) throw new Error('Workspace document manager is closing');
    const activeConfig = this.remoteStreamsConfig;
    const bucketId = activeConfig?.bucketId ?? this.encryptedWorkspace.bucketId();
    const resolveProvider = this.encryptedWorkspace.resolveRoostProvider;
    const repositoryDirectory = this.encryptedWorkspace.repositoryDirectory;
    if (
      !activeConfig ||
      !bucketId ||
      bucketId === LORO_STREAMS_BUCKET_ID ||
      !resolveProvider ||
      !repositoryDirectory
    ) {
      throw new Error('Encrypted Roost Streams config is unavailable');
    }
    return {
      workspaceId: this.workspaceId,
      streamsBaseUrl: activeConfig.streamsBaseUrl,
      bucketId,
      repositoryDirectory,
      ...(activeConfig.shardHostSuffix !== undefined
        ? { shardHostSuffix: activeConfig.shardHostSuffix }
        : {}),
      auth: activeConfig.auth,
      payloadProtection: { resolveProvider },
      logger: this.logger,
      trackSync: (sync, onDetach) => this.trackAuxiliaryRoostSync(sync, onDetach),
      reportDrainFailure: (error) => this.recordEncryptedRoostHandleError(error),
    };
  }

  subscribeRoostRemoteRead(sessionId: SessionId, listener: SessionDataChangeListener): () => void {
    if (this.cleaningUp) return () => {};
    let entries = this.roostRemoteReadSubscriptions.get(sessionId);
    if (!entries) {
      entries = new Set();
      this.roostRemoteReadSubscriptions.set(sessionId, entries);
    }
    const entry: { readonly listener: SessionDataChangeListener; unsubscribe?: () => void } = {
      listener,
    };
    entries.add(entry);
    const remoteReadSync = this.roostCloudHistory?.remoteReadSync;
    if (remoteReadSync) {
      entry.unsubscribe = remoteReadSync.subscribe(sessionId, listener);
    }
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const unsub = entry.unsubscribe;
      entry.unsubscribe = undefined;
      unsub?.();
      const set = this.roostRemoteReadSubscriptions.get(sessionId);
      if (!set) return;
      set.delete(entry);
      if (set.size === 0) this.roostRemoteReadSubscriptions.delete(sessionId);
    };
  }

  private bindRoostRemoteReadSubscriptions(
    remoteReadSync: RoostRemoteReadSyncLegacy,
    notifyStructure: boolean
  ): void {
    for (const [sessionId, entries] of this.roostRemoteReadSubscriptions) {
      for (const entry of [...entries]) {
        if (!entries.has(entry)) continue;
        entry.unsubscribe?.();
        entry.unsubscribe = remoteReadSync.subscribe(sessionId, entry.listener);
        if (notifyStructure) {
          try {
            entry.listener({ kind: 'structure' });
          } catch (error) {
            this.logger.debug(
              `[${sessionId}] Roost remote read observer failed on reattach: ${formatErrorMessage(error)}`
            );
          }
        }
      }
    }
  }

  private detachRoostRemoteReadSubscriptions(): void {
    for (const entries of this.roostRemoteReadSubscriptions.values()) {
      for (const entry of entries) {
        entry.unsubscribe = undefined;
      }
    }
  }

  private purgeRoostRemoteReadCache(sessionId: SessionId): void {
    const state = this.roostCloudHistory;
    if (!state) return;
    if (state.remoteReadSync) {
      state.remoteReadSync.purgeSession(sessionId);
    } else {
      (state.pendingRemotePurges ??= new Set()).add(sessionId);
    }
  }

  enableRoostCloudHistory(machineId: MachineId): void {
    this.localMachineId ??= machineId;
    if (!this.streamsTokens) return;
    if (
      this.encryptedWorkspace &&
      (!this.encryptedWorkspace.resolveRoostProvider ||
        !this.encryptedWorkspace.repositoryDirectory)
    )
      return;
    this.roostCloudHistoryMachineId = machineId;
    try {
      this.startRoostCloudHistory();
    } catch (error) {
      this.logger.warn('Roost cloud history could not start', formatErrorMessage(error));
    }
  }

  enableEncryptedCommandRoostRemoteRead(): void {
    if (!this.encryptedWorkspace || !this.streamsTokens) return;
    if (
      !this.encryptedWorkspace.resolveRoostProvider ||
      !this.encryptedWorkspace.repositoryDirectory
    ) {
      return;
    }
    if (this.roostCloudHistoryMachineId) return;
    this.encryptedCommandRoostRemoteReadEnabled = true;
    try {
      this.startRoostCloudHistory();
    } catch (error) {
      this.logger.warn(
        'Encrypted command Roost remote read could not start',
        formatErrorMessage(error)
      );
    }
  }

  private startRoostCloudHistory(): void {
    // Only the private session provider knows the pair and sharing policy.
    const privateOnly = Boolean(this.nativeRoost && this.encryptedWorkspace);
    const machineId = this.roostCloudHistoryMachineId;
    const nativePlaintextRemoteReadOnly =
      Boolean(this.nativeRoost) && !this.encryptedWorkspace && Boolean(machineId);
    const commandRemoteReadOnly =
      !machineId && this.encryptedCommandRoostRemoteReadEnabled && Boolean(this.encryptedWorkspace);
    const remoteReadOnly = nativePlaintextRemoteReadOnly || commandRemoteReadOnly;
    const config = this.remoteStreamsConfig;
    if (
      this.cleaningUp ||
      (!machineId && !remoteReadOnly) ||
      !this.remoteStreamsAttached ||
      !config ||
      (this.encryptedWorkspace && this.getUnresolvedEncryptedRoostHandleError())
    ) {
      return;
    }
    if (this.roostCloudHistory) {
      const state = this.roostCloudHistory;
      if (state.sync || state.remoteReadSync || state.draining) return;
      const sync = state.createSync?.();
      let remoteReadSync: RoostRemoteReadSyncLegacy | undefined;
      try {
        remoteReadSync = state.createRemoteReadSync?.();
      } catch (error) {
        if (sync) void sync.close().catch(() => {});
        throw error;
      }
      state.sync = sync;
      state.remoteReadSync = remoteReadSync;
      if (remoteReadSync) {
        if (state.pendingRemotePurges && state.pendingRemotePurges.size > 0) {
          for (const sessionId of state.pendingRemotePurges) {
            remoteReadSync.purgeSession(sessionId);
          }
          state.pendingRemotePurges.clear();
        }
        this.bindRoostRemoteReadSubscriptions(remoteReadSync, true);
      }
      if (sync) {
        for (const [sessionId, kind] of state.pending) {
          if (kind === 'probe') this.probeRoostCloudHistory(sessionId);
          else this.enqueueRoostCloudHistory(sessionId, kind === 'remove');
        }
        state.pending.clear();
      }
      return;
    }
    const resolveEncryptedRoostSyncOptions = (
      activeConfig: NonNullable<typeof this.remoteStreamsConfig>
    ) => {
      if (!this.encryptedWorkspace) return undefined;
      const bucketId = activeConfig.bucketId ?? this.encryptedWorkspace.bucketId();
      const resolveProvider = this.encryptedWorkspace.resolveRoostProvider;
      const repositoryDirectory = this.encryptedWorkspace.repositoryDirectory;
      if (
        !bucketId ||
        bucketId === LORO_STREAMS_BUCKET_ID ||
        !resolveProvider ||
        !repositoryDirectory
      ) {
        throw new Error('Encrypted Roost Streams config is unavailable');
      }
      return {
        bucketId,
        repositoryDirectory,
        payloadProtection: { resolveProvider },
      };
    };
    if (remoteReadOnly) {
      const createRemoteReadSync = () => {
        const activeConfig = this.remoteStreamsConfig;
        if (!activeConfig) throw new Error('Roost Streams config is unavailable');
        if (nativePlaintextRemoteReadOnly) {
          return new RoostRemoteReadSyncLegacy({
            workspaceId: this.workspaceId,
            streamsBaseUrl: activeConfig.streamsBaseUrl,
            shardHostSuffix: activeConfig.shardHostSuffix,
            webSocketEnabled: activeConfig.webSocketEnabled,
            auth: activeConfig.auth,
            logger: this.logger,
          });
        }
        const encrypted = resolveEncryptedRoostSyncOptions(activeConfig);
        if (!encrypted) throw new Error('Encrypted Roost Streams config is unavailable');
        const dbPath = (this.encryptedCommandRoostRemoteReadDbPath ??= join(
          encrypted.repositoryDirectory,
          'roost',
          `command-read-${randomUUID()}.sqlite3`
        ));
        return new RoostRemoteReadSyncLegacy({
          workspaceId: this.workspaceId,
          streamsBaseUrl: activeConfig.streamsBaseUrl,
          bucketId: encrypted.bucketId,
          payloadProtection: encrypted.payloadProtection,
          dbPath,
          shardHostSuffix: activeConfig.shardHostSuffix,
          webSocketEnabled: activeConfig.webSocketEnabled,
          auth: activeConfig.auth,
          logger: this.logger,
        });
      };
      const observation = this.repo.observeDocs(
        (event) => {
          if (event.kind !== 'doc-existence-changed' && event.kind !== 'doc-metadata') return;
          const sessionId = getSessionIdFromRoomId(event.docId);
          if (!sessionId) return;
          if (
            event.kind === 'doc-existence-changed' &&
            (event.to === 'deleted' || event.to === 'missing')
          ) {
            this.purgeRoostRemoteReadCache(sessionId);
          } else if (
            nativePlaintextRemoteReadOnly &&
            event.kind === 'doc-metadata' &&
            'machineId' in event.patch
          ) {
            this.purgeRoostRemoteReadCache(sessionId);
          }
        },
        {
          query: { prefix: SESSION_DOC_PREFIX },
          filter: nativePlaintextRemoteReadOnly
            ? { kinds: ['doc-existence-changed', 'doc-metadata'], metadataFields: ['machineId'] }
            : { kinds: ['doc-existence-changed'] },
        }
      );
      const unsubscribeOnline = this.connectionRecovery.onStreamsOnline(() => {
        this.roostCloudHistory?.remoteReadSync?.nudgeOnline();
      });
      const unsubscribeEpochReady = this.encryptedWorkspace?.subscribeEpochReady?.(() => {
        this.roostCloudHistory?.remoteReadSync?.nudgeOnline();
      });
      let remoteReadSync: RoostRemoteReadSyncLegacy;
      try {
        remoteReadSync = createRemoteReadSync();
      } catch (error) {
        observation.unsubscribe();
        unsubscribeOnline();
        unsubscribeEpochReady?.();
        throw error;
      }
      this.roostCloudHistory = {
        remoteReadSync,
        createRemoteReadSync,
        pending: new Map(),
        pendingRemotePurges: new Set(),
        unsubscribe: observation.unsubscribe,
        unsubscribeOnline,
        ...(unsubscribeEpochReady ? { unsubscribeEpochReady } : {}),
      };
      this.bindRoostRemoteReadSubscriptions(remoteReadSync, true);
      return;
    }
    if (!machineId) return;
    const metadata = async (sessionId: SessionId, signal: AbortSignal) => {
      signal.throwIfAborted();
      const doc = await this.repo.getDocMeta(getSessionRoomId(sessionId));
      signal.throwIfAborted();
      return isLoroRepoDocDeleted(doc) ? undefined : (doc?.meta as SessionMeta | undefined);
    };
    const owns = (meta: SessionMeta | undefined): meta is SessionMeta =>
      meta?.machineId === machineId && meta.historyBackend === 'roost';
    const trackedFields = [
      'machineId',
      'historyBackend',
      'processingUserMsgId',
      'latestUserMsgId',
      'lastHandledUserMsgId',
      'settledActivationUserMsgId',
      'lastMissingHistoryUserMsgId',
      'missingHistoryUserMsgIds',
      'steerTurnStatuses',
    ] as const;
    type KnownRoostMeta = Partial<Record<(typeof trackedFields)[number], unknown>>;
    const knownMeta = new Map<SessionId, KnownRoostMeta>();
    const knownMetaVersion = new Map<SessionId, number>();
    const bumpKnownMetaVersion = (sessionId: SessionId) => {
      knownMetaVersion.set(sessionId, (knownMetaVersion.get(sessionId) ?? 0) + 1);
    };
    const captureMeta = (meta: SessionMeta): KnownRoostMeta => {
      const entry: KnownRoostMeta = {};
      for (const field of trackedFields) {
        if (field in meta) entry[field] = meta[field];
      }
      return entry;
    };
    const isKnownOwned = (sessionId: SessionId): boolean => {
      const entry = knownMeta.get(sessionId);
      return entry?.machineId === machineId && entry.historyBackend === 'roost';
    };
    const createSync = () => {
      const activeConfig = this.remoteStreamsConfig;
      if (!activeConfig) throw new Error('Roost Streams config is unavailable');
      const encrypted = resolveEncryptedRoostSyncOptions(activeConfig);
      return new RoostStreamsSyncLegacy({
        workspaceId: this.workspaceId,
        streamsBaseUrl: activeConfig.streamsBaseUrl,
        ...(encrypted
          ? {
              bucketId: encrypted.bucketId,
              payloadProtection: encrypted.payloadProtection,
              acquireOwner: () =>
                acquireRoostStreamsSyncOwner({
                  dbPath: join(encrypted.repositoryDirectory, 'roost', 'history.sqlite3'),
                }),
            }
          : {}),
        shardHostSuffix: activeConfig.shardHostSuffix,
        webSocketEnabled: activeConfig.webSocketEnabled,
        auth: activeConfig.auth,
        isOwned: async (sessionId, signal) => {
          if (privateOnly && !sessionId.startsWith('ps1_')) return false;
          const versionBefore = knownMetaVersion.get(sessionId) ?? 0;
          const meta = await metadata(sessionId, signal);
          if ((knownMetaVersion.get(sessionId) ?? 0) === versionBefore) {
            if (meta) knownMeta.set(sessionId, captureMeta(meta));
            else knownMeta.delete(sessionId);
          }
          return owns(meta);
        },
        isSessionActive: (sessionId) => {
          if (this.peekSessionDoc(sessionId) !== undefined) return true;
          const entry = knownMeta.get(sessionId);
          return entry !== undefined && hasPendingUserTurnActivation(entry as SessionMeta);
        },
        logger: this.logger,
      });
    };
    const createRemoteReadSync = () => {
      const activeConfig = this.remoteStreamsConfig;
      if (!activeConfig) throw new Error('Roost Streams config is unavailable');
      const encrypted = resolveEncryptedRoostSyncOptions(activeConfig);
      return new RoostRemoteReadSyncLegacy({
        workspaceId: this.workspaceId,
        streamsBaseUrl: activeConfig.streamsBaseUrl,
        ...(encrypted
          ? {
              bucketId: encrypted.bucketId,
              payloadProtection: encrypted.payloadProtection,
              dbPath: join(encrypted.repositoryDirectory, 'roost', 'remote-read.sqlite3'),
            }
          : {}),
        shardHostSuffix: activeConfig.shardHostSuffix,
        webSocketEnabled: activeConfig.webSocketEnabled,
        auth: activeConfig.auth,
        logger: this.logger,
      });
    };
    const observation = this.repo.observeDocs(
      (event) => {
        if (event.kind !== 'doc-metadata' && event.kind !== 'doc-existence-changed') return;
        const sessionId = getSessionIdFromRoomId(event.docId);
        if (!sessionId) return;
        if (
          event.kind === 'doc-existence-changed' &&
          (event.to === 'deleted' || event.to === 'missing')
        ) {
          bumpKnownMetaVersion(sessionId);
          const wasOwned = isKnownOwned(sessionId);
          knownMeta.delete(sessionId);
          this.purgeRoostRemoteReadCache(sessionId);
          if (wasOwned) this.enqueueRoostCloudHistory(sessionId, true);
        } else if (
          event.kind === 'doc-existence-changed' &&
          event.from === 'deleted' &&
          event.to === 'active'
        ) {
          bumpKnownMetaVersion(sessionId);
          this.roostCloudHistory?.pending.delete(sessionId);
          this.roostCloudHistory?.sync?.cancelRemove(sessionId);
          const restored = this.repo.listDocSync({ prefix: event.docId, limit: 1 })[0];
          const meta =
            restored && restored.docId === event.docId && !restored.deleted
              ? (restored.meta as SessionMeta | undefined)
              : undefined;
          if (meta) knownMeta.set(sessionId, captureMeta(meta));
          else knownMeta.delete(sessionId);
          if (owns(meta)) {
            if (
              hasPendingUserTurnActivation(meta) ||
              this.peekSessionDoc(sessionId) !== undefined
            ) {
              this.wakeRoostCloudHistory(sessionId);
            } else {
              this.probeRoostCloudHistory(sessionId);
            }
          }
        } else if (event.kind === 'doc-metadata') {
          bumpKnownMetaVersion(sessionId);
          const prev = knownMeta.get(sessionId);
          const wasOwned = isKnownOwned(sessionId);
          const prevMachineId = prev?.machineId;
          const next: KnownRoostMeta = { ...(prev ?? {}) };
          for (const field of trackedFields) {
            if (field in event.patch) next[field] = event.patch[field];
          }
          knownMeta.set(sessionId, next);
          const nowOwned = next.machineId === machineId && next.historyBackend === 'roost';
          const hasActivation = hasPendingUserTurnActivation(next as SessionMeta);
          const machineChanged =
            prevMachineId !== undefined &&
            'machineId' in event.patch &&
            next.machineId !== prevMachineId;
          if ((!wasOwned && nowOwned) || machineChanged) {
            this.purgeRoostRemoteReadCache(sessionId);
          }
          if (wasOwned && !nowOwned) {
            this.recheckRoostCloudHistory(sessionId);
          } else if (nowOwned) {
            if (hasActivation) this.wakeRoostCloudHistory(sessionId);
            else if (!wasOwned) this.probeRoostCloudHistory(sessionId);
          }
        }
      },
      {
        query: { prefix: privateOnly ? `${SESSION_DOC_PREFIX}ps1_` : SESSION_DOC_PREFIX },
        filter: {
          kinds: ['doc-metadata', 'doc-existence-changed'],
          metadataFields: [...trackedFields],
        },
      }
    );
    const unsubscribeOnline = this.connectionRecovery.onStreamsOnline(() => {
      this.roostCloudHistory?.sync?.nudgeOnline();
      this.roostCloudHistory?.remoteReadSync?.nudgeOnline();
    });
    const unsubscribeEpochReady = this.encryptedWorkspace?.subscribeEpochReady?.(() => {
      this.roostCloudHistory?.sync?.nudgeOnline();
      this.roostCloudHistory?.remoteReadSync?.nudgeOnline();
    });
    let sync: RoostStreamsSyncLegacy | undefined;
    let remoteReadSync: RoostRemoteReadSyncLegacy;
    try {
      sync = createSync();
      remoteReadSync = createRemoteReadSync();
    } catch (error) {
      observation.unsubscribe();
      unsubscribeOnline();
      unsubscribeEpochReady?.();
      if (sync) void sync.close().catch(() => {});
      throw error;
    }
    this.roostCloudHistory = {
      sync,
      remoteReadSync,
      createSync,
      createRemoteReadSync,
      pending: new Map(),
      pendingRemotePurges: new Set(),
      unsubscribe: observation.unsubscribe,
      unsubscribeOnline,
      ...(unsubscribeEpochReady ? { unsubscribeEpochReady } : {}),
    };
    this.bindRoostRemoteReadSubscriptions(remoteReadSync, true);
    for (const row of observation.snapshot) {
      const sessionId = getSessionIdFromRoomId(row.docId);
      const meta = row.meta as SessionMeta | undefined;
      if (!sessionId || row.deleted) continue;
      if (meta) knownMeta.set(sessionId, captureMeta(meta));
      if (!owns(meta)) continue;
      if (hasPendingUserTurnActivation(meta) || this.peekSessionDoc(sessionId) !== undefined) {
        this.wakeRoostCloudHistory(sessionId);
      } else {
        this.probeRoostCloudHistory(sessionId);
      }
    }
  }

  private probeRoostCloudHistory(sessionId: SessionId): void {
    const state = this.roostCloudHistory;
    if (!state) return;
    if (state.sync) {
      state.sync.enqueueIfPendingLocal(sessionId);
    } else if (!state.pending.has(sessionId)) {
      state.pending.set(sessionId, 'probe');
    }
  }

  private enqueueRoostCloudHistory(
    sessionId: SessionId,
    removed = false,
    localStreamId?: string
  ): void {
    const state = this.roostCloudHistory;
    if (!state) return;
    if (state.sync) {
      if (removed) state.sync.remove(sessionId);
      else state.sync.enqueue(sessionId, localStreamId);
    } else if (removed || state.pending.get(sessionId) !== 'remove') {
      state.pending.set(sessionId, removed ? 'remove' : 'enqueue');
    }
  }

  private recheckRoostCloudHistory(sessionId: SessionId): void {
    const state = this.roostCloudHistory;
    if (!state) return;
    if (state.sync) state.sync.recheck(sessionId);
    else if (state.pending.get(sessionId) !== 'remove') state.pending.delete(sessionId);
  }

  private wakeRoostCloudHistory(sessionId: SessionId): void {
    const state = this.roostCloudHistory;
    if (!state) return;
    if (state.sync) state.sync.wake(sessionId);
    else if (state.pending.get(sessionId) !== 'remove') state.pending.set(sessionId, 'enqueue');
  }

  private async syncRoostCloudHistory(
    sessionId: SessionId,
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal }
  ): Promise<boolean> {
    if (this.hasNativeRoostHistory(sessionId)) {
      if (!this.encryptedWorkspace) {
        const record = await this.repo.getDocMeta(getSessionRoomId(sessionId));
        const sessionMeta = !isLoroRepoDocDeleted(record)
          ? (record?.meta as Partial<SessionMeta> | undefined)
          : undefined;
        if (this.isRemotePlaintextSessionMeta(sessionMeta)) {
          return true;
        }
      }
      const adapter = await this.getNativeRoostAdapter();
      return await adapter.syncStream(
        getLoroSessionHistoryStreamId(this.workspaceId, sessionId),
        options
      );
    }
    const sync = this.roostCloudHistory?.sync;
    if (!sync) {
      const expectsCloudSync =
        Boolean(this.streamsTokens) &&
        (!this.encryptedWorkspace ||
          (Boolean(this.encryptedWorkspace.resolveRoostProvider) &&
            Boolean(this.encryptedWorkspace.repositoryDirectory))) &&
        this.roostCloudHistoryMachineId !== undefined;
      return !expectsCloudSync;
    }
    return await sync.syncSession(sessionId, options);
  }

  private getUnresolvedEncryptedRoostHandleError(): Error | undefined {
    if (this.unresolvedEncryptedRoostHandleError) return this.unresolvedEncryptedRoostHandleError;
    return this.pendingEncryptedRoostReleases.values().next().value?.error;
  }

  private recordEncryptedRoostHandleError(error: unknown): void {
    if (!this.encryptedWorkspace || !isRoostHandleReleaseUnconfirmed(error)) return;
    const wrapped = error instanceof Error ? error : new Error(formatErrorMessage(error));
    const settled = pendingRoostHandleRelease(error);
    if (settled) {
      if (this.recordedPendingRoostReleaseSettlements.has(settled)) return;
      this.recordedPendingRoostReleaseSettlements.add(settled);
      const entry = { error: wrapped, settled };
      this.pendingEncryptedRoostReleases.add(entry);
      void settled
        .then(
          (ok) => {
            this.pendingEncryptedRoostReleases.delete(entry);
            if (!ok) {
              this.unresolvedEncryptedRoostHandleError ??= wrapped;
              return;
            }
            if (
              !this.cleaningUp &&
              !this.getUnresolvedEncryptedRoostHandleError() &&
              this.remoteStreamsAttached &&
              (this.roostCloudHistoryMachineId || this.encryptedCommandRoostRemoteReadEnabled)
            ) {
              this.startRoostCloudHistory();
            }
          },
          () => {
            this.pendingEncryptedRoostReleases.delete(entry);
            this.unresolvedEncryptedRoostHandleError ??= wrapped;
          }
        )
        .catch((error) => {
          this.logger.warn(
            `[${this.workspaceId}] Roost cloud history recovery could not resume: ${formatErrorMessage(error)}`
          );
        });
      return;
    }
    this.unresolvedEncryptedRoostHandleError ??= wrapped;
  }

  private trackRoostDrain(promise: Promise<Error[]>): {
    readonly promise: Promise<Error[]>;
    settled: boolean;
    errors: Error[];
  } {
    const tracked = {
      promise: promise.then(
        (errors) => {
          tracked.settled = true;
          tracked.errors = errors;
          for (const error of errors) this.recordEncryptedRoostHandleError(error);
          return errors;
        },
        (error) => {
          const wrapped = error instanceof Error ? error : new Error(formatErrorMessage(error));
          tracked.settled = true;
          tracked.errors = [wrapped];
          this.recordEncryptedRoostHandleError(wrapped);
          return [wrapped];
        }
      ),
      settled: false,
      errors: [] as Error[],
    };
    return tracked;
  }

  private joinTrackedRoostDrains(
    drains: ReadonlyArray<{
      readonly promise: Promise<Error[]>;
      settled: boolean;
      errors: Error[];
    }>
  ): {
    readonly promise: Promise<Error[]>;
    settled: boolean;
    errors: Error[];
  } {
    if (drains.length === 1) return drains[0]!;
    const allSettled = drains.every((drain) => drain.settled);
    const joined = {
      promise: Promise.all(drains.map((drain) => drain.promise)).then((lists) => {
        const errors = lists.flat();
        joined.settled = true;
        joined.errors = errors;
        return errors;
      }),
      settled: allSettled,
      errors: allSettled ? drains.flatMap((drain) => drain.errors) : ([] as Error[]),
    };
    return joined;
  }

  private detachAndDrainAuxiliaryRoostSyncs(): Array<{
    readonly promise: Promise<Error[]>;
    settled: boolean;
    errors: Error[];
  }> {
    const extraEntries = [...this.auxiliaryRoostSyncs];
    this.auxiliaryRoostSyncs.clear();
    const drains = extraEntries.map((entry) => {
      const drain = this.trackRoostDrain(
        this.drainRoostCloudHistory(undefined, undefined, [entry.sync])
      );
      const drainPromise = drain.promise.then((errors) => {
        const failure = errors.find(isRoostHandleReleaseUnconfirmed) ?? errors[0];
        if (failure) throw failure;
      });
      void drainPromise.catch(() => {});
      return { entry, drain, drainPromise };
    });
    for (const { entry, drainPromise } of drains) {
      try {
        entry.onDetach?.(drainPromise);
      } catch {}
    }
    return drains.map((item) => item.drain);
  }

  private drainRoostCloudHistory(
    sync?: RoostStreamsSyncLegacy,
    remoteReadSync?: RoostRemoteReadSyncLegacy,
    extraSyncs: readonly RoostStreamsSyncLegacy[] = []
  ): Promise<Error[]> {
    const errors: Error[] = [];
    const tasks: Promise<void>[] = [];
    for (const target of [...(sync ? [sync] : []), ...extraSyncs]) {
      tasks.push(
        target.close().catch((error) => {
          const wrapped = error instanceof Error ? error : new Error(formatErrorMessage(error));
          errors.push(wrapped);
          const reasons =
            cleanupFailureReasons(error).join(', ') || 'underlying reason unavailable';
          this.logger.warn(`[${this.workspaceId}] Roost cloud history release failed: ${reasons}`);
        })
      );
    }
    if (remoteReadSync) {
      tasks.push(
        remoteReadSync.close().catch((error) => {
          const wrapped = error instanceof Error ? error : new Error(formatErrorMessage(error));
          errors.push(wrapped);
          const reasons =
            cleanupFailureReasons(error).join(', ') || 'underlying reason unavailable';
          this.logger.warn(
            `[${this.workspaceId}] Roost remote read sync release failed: ${reasons}`
          );
        })
      );
    }
    return Promise.all(tasks).then(() => errors);
  }

  private awaitBoundedRoostDrain(drain: {
    readonly promise: Promise<Error[]>;
    readonly settled: boolean;
    readonly errors: Error[];
  }): Promise<{ readonly settled: boolean; readonly errors: readonly Error[] }> {
    if (drain.settled) return Promise.resolve({ settled: true, errors: drain.errors });
    const budgetMs = this.roostCloudHistoryDrainBudgetMs;
    if (budgetMs <= 0) return Promise.resolve({ settled: false, errors: [] });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<{ readonly settled: boolean; readonly errors: readonly Error[] }>(
      (resolve) => {
        timer = setTimeout(() => resolve({ settled: false, errors: [] }), budgetMs);
      }
    );
    return Promise.race([
      drain.promise
        .then(
          (errors) => ({ settled: true, errors }),
          (error) => ({
            settled: true,
            errors: [error instanceof Error ? error : new Error(formatErrorMessage(error))],
          })
        )
        .finally(() => {
          if (timer !== undefined) clearTimeout(timer);
        }),
      timeout,
    ]);
  }

  private pauseRoostCloudHistory(): Promise<void> {
    const extraDrains = this.detachAndDrainAuxiliaryRoostSyncs();
    const extraDrain =
      extraDrains.length > 0 ? this.joinTrackedRoostDrains(extraDrains) : undefined;

    const state = this.roostCloudHistory;
    const waitList: Array<{
      readonly promise: Promise<Error[]>;
      settled: boolean;
      errors: Error[];
    }> = [];
    if (state) {
      const sync = state.sync;
      const remoteReadSync = state.remoteReadSync;
      if (sync || remoteReadSync) {
        state.sync = undefined;
        state.remoteReadSync = undefined;
        if (remoteReadSync) this.detachRoostRemoteReadSubscriptions();
        if (sync) {
          for (const [sessionId, removed] of sync.pendingWork())
            this.enqueueRoostCloudHistory(sessionId, removed);
          for (const sessionId of sync.pendingBacklogProbes?.() ?? [])
            this.probeRoostCloudHistory(sessionId);
        }
        const draining = this.trackRoostDrain(this.drainRoostCloudHistory(sync, remoteReadSync));
        state.draining = draining;
        void draining.promise
          .then(() => {
            if (state.draining === draining) state.draining = undefined;
            if (this.encryptedWorkspace && this.getUnresolvedEncryptedRoostHandleError()) {
              this.logger.warn(
                `[${this.workspaceId}] Skipping encrypted Roost cloud history resume after unconfirmed handle release`
              );
              return;
            }
            if (
              this.roostCloudHistory === state &&
              !this.cleaningUp &&
              this.remoteStreamsAttached
            ) {
              this.startRoostCloudHistory();
            }
          })
          .catch((error) => {
            this.logger.warn('Roost cloud history could not resume', formatErrorMessage(error));
          });
      }
      if (state.draining) waitList.push(state.draining);
    }
    if (extraDrain) waitList.push(extraDrain);
    if (this.roostCloudHistoryDraining && !waitList.includes(this.roostCloudHistoryDraining)) {
      waitList.push(this.roostCloudHistoryDraining);
    }
    if (waitList.length === 0) return Promise.resolve();
    const combined = this.joinTrackedRoostDrains(waitList);
    if (extraDrain) {
      const previous = this.roostCloudHistoryDraining;
      const trackedExtra = previous
        ? this.joinTrackedRoostDrains([previous, extraDrain])
        : extraDrain;
      this.roostCloudHistoryDraining = trackedExtra;
      void trackedExtra.promise.finally(() => {
        if (this.roostCloudHistoryDraining === trackedExtra) {
          this.roostCloudHistoryDraining = undefined;
        }
      });
    }
    return this.awaitBoundedRoostDrain(combined).then((result) => {
      if (!result.settled && this.cleaningUp) {
        this.roostCloudHistoryDrainBudgetMs = 0;
      }
    });
  }

  private async closeRoostCloudHistory(): Promise<
    | {
        readonly promise: Promise<Error[]>;
        settled: boolean;
        errors: Error[];
      }
    | undefined
  > {
    const state = this.roostCloudHistory;
    this.roostCloudHistory = undefined;
    this.detachRoostRemoteReadSubscriptions();
    this.roostRemoteReadSubscriptions.clear();
    const extraDrains = this.detachAndDrainAuxiliaryRoostSyncs();
    let draining:
      | {
          readonly promise: Promise<Error[]>;
          settled: boolean;
          errors: Error[];
        }
      | undefined;
    try {
      state?.unsubscribe();
      state?.unsubscribeOnline?.();
      state?.unsubscribeEpochReady?.();
    } finally {
      const trackedDrains: Array<{
        readonly promise: Promise<Error[]>;
        settled: boolean;
        errors: Error[];
      }> = [];
      if (this.roostCloudHistoryDraining) trackedDrains.push(this.roostCloudHistoryDraining);
      if (state?.draining && state.draining !== this.roostCloudHistoryDraining) {
        trackedDrains.push(state.draining);
      }
      trackedDrains.push(...extraDrains);
      if (state?.sync || state?.remoteReadSync) {
        trackedDrains.push(
          this.trackRoostDrain(this.drainRoostCloudHistory(state?.sync, state?.remoteReadSync))
        );
      }
      if (trackedDrains.length > 0) {
        draining = this.joinTrackedRoostDrains(trackedDrains);
        this.roostCloudHistoryDraining = draining;
        const tracked = draining;
        void tracked.promise.finally(() => {
          if (this.roostCloudHistoryDraining === tracked) {
            this.roostCloudHistoryDraining = undefined;
          }
        });
      }
    }
    return draining;
  }

  prioritizeRoostCloudHistory(sessionId: SessionId): void {
    this.roostCloudHistory?.sync?.prioritize(sessionId);
  }
  /** Native Workspace Meta owner; released after the repo on destroy. */
  private nativeMeta: NativeWorkspaceMeta | null = null;
  private nativeRepoClient: Parameters<typeof attachNativeCloudWorkspace>[0]['client'] | null =
    null;
  private nativeRoost: {
    readonly client: NativeRoostRepoClient;
    readonly dataDir: string;
    readonly projectionLanes: Semaphore.Semaphore;
    readonly adapters: Map<string, Promise<RepoRoostNativeClient>>;
    readonly historyFactory: SessionBackendFactory;
    readonly unsubscribeExistence: () => void;
    readonly onSessionDocClosed: (sessionId: SessionId) => void;
  } | null = null;
  private nativeCloudWorkspace: {
    workspace: NativeCloudWorkspace;
    closeTokens: () => Promise<void>;
  } | null = null;
  private nativeCloudWorkspaceAttach: Promise<void> | null = null;

  private static async connectNativeCloudWorkspace(options: {
    readonly client: Parameters<typeof attachNativeCloudWorkspace>[0]['client'];
    readonly workspaceId: WorkspaceId;
    readonly streamsTokens: CloudStreamsTokenPort;
    readonly logger: Logger;
  }): Promise<{
    workspace: NativeCloudWorkspace;
    closeTokens: () => Promise<void>;
  }> {
    const tokenProvider = options.streamsTokens.createTokenProviderLegacy({
      workspaceId: options.workspaceId,
    });
    const auth = tokenProvider.createAuthCallback();
    let configureFailures = 0;
    try {
      const workspace = await attachNativeCloudWorkspace({
        client: options.client,
        workspaceId: options.workspaceId,
        streamsToken: async (rejectedToken) => {
          const token = await auth(
            rejectedToken
              ? { reason: 'unauthorized', previousToken: rejectedToken }
              : { reason: 'request' }
          );
          if (!token) throw new Error('native_cloud_streams_token_unavailable');
          return {
            token,
            expiresIn: 300,
            gatewayBaseUrl: getLoroStreamsBaseUrl(tokenProvider.getGatewayBaseUrl()),
            bucketId: LORO_STREAMS_BUCKET_ID,
          };
        },
        onRemoteConfigureFailure: (error) => {
          if (configureFailures++ % 10 === 0)
            options.logger.warn(
              `[${options.workspaceId}] Native cloud remote not configured yet; retrying (attempt=${configureFailures}): ${formatErrorMessage(error)}`
            );
        },
        webSocket: isNativeLoroStreamsWebSocketEnabled(process.env.LODY_LORO_STREAMS_WS_ENABLED),
      });
      return {
        workspace,
        closeTokens: () => tokenProvider.close().catch(() => {}),
      };
    } catch (error) {
      await tokenProvider.close().catch(() => {});
      throw error;
    }
  }

  private async ensureNativeCloudWorkspaceAttached(): Promise<void> {
    if (
      this.cleaningUp ||
      this.offline ||
      this.encryptedWorkspace ||
      !this.streamsTokens ||
      !this.nativeRepoClient ||
      this.nativeCloudWorkspace
    ) {
      return;
    }
    if (!this.nativeCloudWorkspaceAttach) {
      const client = this.nativeRepoClient;
      const streamsTokens = this.streamsTokens;
      const pending = LoroDocumentManager.connectNativeCloudWorkspace({
        client,
        workspaceId: this.workspaceId,
        streamsTokens,
        logger: this.logger,
      })
        .then(async (attached) => {
          if (this.cleaningUp) {
            attached.workspace.close();
            await attached.closeTokens();
            return;
          }
          this.nativeCloudWorkspace = attached;
        })
        .finally(() => {
          if (this.nativeCloudWorkspaceAttach === pending) {
            this.nativeCloudWorkspaceAttach = null;
          }
        });
      this.nativeCloudWorkspaceAttach = pending;
    }
    await this.nativeCloudWorkspaceAttach;
  }

  hasNativeRoostHistory(sessionId?: SessionId): boolean {
    return this.nativeRoost !== null && !this.usesPrivateSessionProvider(sessionId);
  }

  private usesPrivateSessionProvider(sessionId?: SessionId): boolean {
    return Boolean(this.encryptedWorkspace && sessionId?.startsWith('ps1_'));
  }

  private sessionBackendFactory(sessionId: SessionId) {
    return (
      this.sessionHistoryFactory ??
      (this.usesPrivateSessionProvider(sessionId) ? undefined : this.nativeRoost?.historyFactory) ??
      this.ownerHistoryRouter
    );
  }

  private expectsNativeRoostCloudSync(): boolean {
    return Boolean(
      this.encryptedWorkspace ||
      this.nativeCloudWorkspace ||
      this.streamsTokens ||
      getCliPlatformKind() === 'cloud'
    );
  }

  private isRemotePlaintextSessionMeta(meta: Partial<SessionMeta> | undefined): boolean {
    if (this.encryptedWorkspace) return false;
    const localMachineId = this.roostCloudHistoryMachineId ?? this.localMachineId;
    return Boolean(localMachineId && meta?.machineId && meta.machineId !== localMachineId);
  }

  private resolveNativeRoostIdentityPath(sessionDoc?: SessionDocument): string {
    const encryptedDir =
      sessionDoc?.encryptedRepositoryDirectory ?? this.encryptedWorkspace?.repositoryDirectory;
    return encryptedDir
      ? join(encryptedDir, 'roost', 'history.sqlite3')
      : defaultRoostDatabasePath();
  }

  private getNativeRoostAdapter(sessionDoc?: SessionDocument): Promise<RepoRoostNativeClient> {
    const state = this.nativeRoost;
    if (!state) throw new Error('Native Roost history is not enabled for this workspace');
    const identityPath = this.resolveNativeRoostIdentityPath(sessionDoc);
    let pending = state.adapters.get(identityPath);
    if (!pending) {
      pending = loadRoostOwnerLegacy(identityPath).then(
        (owner) =>
          new RepoRoostNativeClient(state.client, this.workspaceId, owner, {
            expectsCloudSync: () => this.expectsNativeRoostCloudSync(),
          })
      );
      state.adapters.set(identityPath, pending);
      pending.catch(() => {
        if (state.adapters.get(identityPath) === pending) state.adapters.delete(identityPath);
      });
    }
    return pending;
  }

  async pullNativeRoostHistory(
    sessionId: SessionId,
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal }
  ): Promise<boolean> {
    if (this.usesPrivateSessionProvider(sessionId))
      return this.syncRoostCloudHistory(sessionId, options);
    if (!this.nativeRoost) return true;
    const adapter = await this.getNativeRoostAdapter();
    return await adapter.syncStream(getLoroSessionHistoryStreamId(this.workspaceId, sessionId), {
      ...options,
      pullOnly: true,
    });
  }

  async pullNativeRoostHistoryOrThrow(
    sessionId: SessionId,
    options?: {
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
      readonly reason?: string;
    }
  ): Promise<void> {
    if (!this.nativeRoost || this.offline) return;
    if (
      !this.expectsNativeRoostCloudSync() &&
      !nativeNamespaceRemote(this.nativeRoost.client, this.workspaceId)
    ) {
      return;
    }
    const synced = await this.pullNativeRoostHistory(sessionId, options);
    if (!synced) {
      const reason = options?.reason ?? 'roost-pull';
      throw new Error(`Roost history sync failed for session ${sessionId} (${reason})`);
    }
  }

  async createNativeRoostSessionServices(
    sessionDoc: SessionDocument,
    options?: { readonly remotePeerWrite?: boolean; readonly disableAutoRead?: boolean }
  ): Promise<RoostSessionBackendServices> {
    const state = this.nativeRoost;
    if (!state) throw new Error('Native Roost history is not enabled for this workspace');
    const adapter = await this.getNativeRoostAdapter(sessionDoc);
    return await createNativeRoostSessionServices(sessionDoc, {
      client: state.client,
      workspaceId: this.workspaceId,
      adapter,
      projectionLanes: state.projectionLanes,
      expectsCloudSync: () => this.expectsNativeRoostCloudSync(),
      remotePeerWrite: options?.remotePeerWrite,
      disableAutoRead: options?.disableAutoRead,
    });
  }

  private configureNativeRoost(roost: {
    readonly client: NativeRoostRepoClient;
    readonly dataDir: string;
  }): void {
    const projectionLanes = Effect.runSync(Semaphore.make(8));
    const nativeFactory = createRoostSessionBackendFactory(async (sessionDoc) => {
      const meta = await sessionDoc.getMetaState();
      const localMachineId = this.roostCloudHistoryMachineId ?? this.localMachineId;
      const remoteOwned = this.encryptedWorkspace
        ? !localMachineId ||
          (meta !== undefined && (!meta.machineId || meta.machineId !== localMachineId))
        : Boolean(localMachineId && meta?.machineId && meta.machineId !== localMachineId);
      const adapter = await this.getNativeRoostAdapter(sessionDoc);
      if (remoteOwned && this.encryptedWorkspace) {
        const readAliveOwnerMachine = async (): Promise<MachineMeta | undefined> => {
          const ownerMachineId = (await sessionDoc.getMetaState())?.machineId ?? meta?.machineId;
          return ownerMachineId
            ? await getAliveDocMeta<MachineMeta>(this.repo, getMachineRoomId(ownerMachineId))
            : undefined;
        };
        const ownerMachine = await readAliveOwnerMachine();
        if (ownerMachine && !machineSupportsE2eeRoostStreams(ownerMachine)) {
          throw new Error(
            'Update Lody on the conversation machine to use encrypted Roost history.'
          );
        }
        const services = await createNativeRoostSessionServices(sessionDoc, {
          client: roost.client,
          workspaceId: this.workspaceId,
          adapter,
          projectionLanes,
          expectsCloudSync: () => this.expectsNativeRoostCloudSync(),
          remotePeerWrite: true,
          disableAutoRead: true,
        });
        return guardRemoteEncryptedNativeRoostServices(services, async () => {
          const currentOwner = await readAliveOwnerMachine();
          if (!machineSupportsE2eeRoostStreams(currentOwner)) {
            throw new Error(
              'Update Lody on the conversation machine to use encrypted Roost history.'
            );
          }
        });
      }
      return await createNativeRoostSessionServices(sessionDoc, {
        client: roost.client,
        workspaceId: this.workspaceId,
        adapter,
        projectionLanes,
        expectsCloudSync: () => this.expectsNativeRoostCloudSync(),
        remotePeerWrite: false,
        disableAutoRead: false,
      });
    });
    const historyFactory: SessionBackendFactory = async (sessionDoc, sessionMeta) => {
      const meta =
        sessionMeta && 'machineId' in sessionMeta && sessionMeta.machineId
          ? (sessionMeta as Partial<SessionMeta>)
          : await sessionDoc.getMetaState();
      if (this.isRemotePlaintextSessionMeta(meta)) {
        if (!this.ownerHistoryRouter) {
          throw new Error('Remote plaintext session history owner router is unavailable');
        }
        return await this.ownerHistoryRouter(sessionDoc, sessionMeta);
      }
      return await nativeFactory(sessionDoc, sessionMeta);
    };
    const pendingPurgeGen = new Map<SessionId, number>();
    const deletedAwaitingClose = new Set<SessionId>();
    const scheduleDeletedPurge = (sessionId: SessionId, docId: string) => {
      if (!this.nativeRoost || this.cleaningUp) return;
      if (this.sessions.has(sessionId) || this.pendingSessionDocs.has(sessionId)) {
        deletedAwaitingClose.add(sessionId);
        return;
      }
      deletedAwaitingClose.delete(sessionId);
      const gen = (pendingPurgeGen.get(sessionId) ?? 0) + 1;
      pendingPurgeGen.set(sessionId, gen);
      const streamId = getLoroSessionHistoryStreamId(this.workspaceId, sessionId);
      void this.withLocalDocOwnership(docId, async () => {
        if (this.cleaningUp || !this.nativeRoost || pendingPurgeGen.get(sessionId) !== gen) {
          return;
        }
        if (this.sessions.has(sessionId) || this.pendingSessionDocs.has(sessionId)) {
          deletedAwaitingClose.add(sessionId);
          return;
        }
        const current = await this.repo.getDocMeta(docId);
        if (!current || !isLoroRepoDocDeleted(current)) return;
        const adapter = await this.getNativeRoostAdapter();
        if (this.cleaningUp || !this.nativeRoost || pendingPurgeGen.get(sessionId) !== gen) {
          return;
        }
        await adapter.purgeStream(streamId);
      }).catch((error: unknown) => {
        this.logger.debug(
          `[${this.workspaceId}] Native Roost purge skipped for deleted session ${sessionId}: ${formatErrorMessage(error)}`
        );
      });
    };
    const existenceWatch = this.repo.observeDocs(
      (event) => {
        if (event.kind !== 'doc-existence-changed') return;
        const sessionId = getSessionIdFromRoomId(event.docId);
        if (!sessionId) return;
        if (event.to === 'active') {
          deletedAwaitingClose.delete(sessionId);
          pendingPurgeGen.set(sessionId, (pendingPurgeGen.get(sessionId) ?? 0) + 1);
          return;
        }
        if (event.to !== 'deleted') return;
        scheduleDeletedPurge(sessionId, event.docId);
      },
      {
        query: { prefix: SESSION_DOC_PREFIX },
        filter: { kinds: ['doc-existence-changed'] },
      }
    );
    this.nativeRoost = {
      client: roost.client,
      dataDir: roost.dataDir,
      projectionLanes,
      adapters: new Map(),
      historyFactory,
      unsubscribeExistence: existenceWatch.unsubscribe,
      onSessionDocClosed: (sessionId) => {
        if (deletedAwaitingClose.delete(sessionId)) {
          scheduleDeletedPurge(sessionId, getSessionRoomId(sessionId));
        }
      },
    };
  }

  private async closeNativeRoost(): Promise<void> {
    const state = this.nativeRoost;
    this.nativeRoost = null;
    if (!state) return;
    state.unsubscribeExistence();
    const settled = await Promise.allSettled([...state.adapters.values()]);
    state.adapters.clear();
    await Promise.allSettled(
      settled
        .filter(
          (item): item is PromiseFulfilledResult<RepoRoostNativeClient> =>
            item.status === 'fulfilled'
        )
        .map((item) => item.value.closeAsync())
    );
  }

  /**
   * Workspace Meta as raw Flock bytes when the engine holds it; null under legacy
   * Meta, where `repo.getMeta()` is the Meta Flock. Workspace bundles use this.
   */
  get nativeWorkspaceMeta() {
    const meta = this.nativeMeta;
    if (!meta) return null;
    return {
      exportFile: () => meta.exportFile(),
      async update(edit: (meta: Flock) => Promise<void>) {
        const flock = Flock.fromFile(await meta.exportFile());
        await edit(flock);
        await meta.importFile(flock.exportFile());
      },
    };
  }

  /** Reader interest belongs to the daemon, never to a discovery request. */
  isEncryptedWorkspace(): boolean {
    return this.encryptedWorkspace !== undefined;
  }

  /** Encrypted workspaces: verified member role from the workspace's own member ledger. */
  async getVerifiedEncryptedMemberRole(): Promise<'owner' | 'admin' | 'member' | 'guest' | null> {
    const e2ee = this.encryptedWorkspace;
    if (!e2ee) return null;
    if (e2ee.readVerifiedMemberRole) {
      return await e2ee.readVerifiedMemberRole();
    }
    if (!e2ee.status) return null;
    try {
      const status = await e2ee.status();
      if (status.upgradeRequired !== null || !status.hasCurrentKey) return null;
      return status.memberRole ?? null;
    } catch {
      return null;
    }
  }

  /** Exact-session read authority for the actual invoking human, with a fresh policy read. */
  async authorizeEncryptedSessionRead(
    target: Parameters<CliE2eeWorkspaceLegacy['authorizeSessionTarget']>[0]
  ): Promise<boolean> {
    if (!this.encryptedWorkspace) throw new Error('e2ee_access_unavailable');
    return Effect.runPromise(this.encryptedWorkspace.authorizeSessionTarget(target));
  }

  /** Encrypted workspaces: one feature request signed as this machine; `null` is no reply. */
  requestEncryptedFeature(
    ...args: Parameters<CliE2eeWorkspaceLegacy['requestFeature']>
  ): ReturnType<CliE2eeWorkspaceLegacy['requestFeature']> {
    if (!this.encryptedWorkspace) return Promise.reject(new Error('e2ee_rpc_unavailable'));
    return this.encryptedWorkspace.requestFeature(...args);
  }

  /** Encrypted workspaces: verify a signed `permissionResponse` (`kind = 4`) and authorize its signer. */
  async verifyEncryptedPermissionResponse(
    input: Parameters<CliE2eeWorkspaceLegacy['verifyPermissionResponse']>[0]
  ): Promise<import('../e2ee/execution-intent-verification').VerifiedPermissionResponseResult> {
    if (!this.encryptedWorkspace?.verifyPermissionResponse) {
      return { allowed: false, reason: 'e2ee_closed' };
    }
    return await Effect.runPromise(this.encryptedWorkspace.verifyPermissionResponse(input));
  }

  /** Encrypted workspaces: a one-shot command's machine access, from this process's ledger. */
  async authorizeEncryptedMachine(machineId: string, localProjectId?: string): Promise<boolean> {
    const e2ee = this.encryptedWorkspace;
    if (!e2ee) throw new Error('e2ee_access_unavailable');
    return await Effect.runPromise(e2ee.authorizeMachineTarget(machineId, localProjectId));
  }

  /** Sign only a Schedule addressed to this machine, using its encrypted runtime. */
  async signScheduleDeclaration(
    document: Parameters<CliE2eeWorkspaceLegacy['signScheduleDeclaration']>[0],
    manualRunKey?: string
  ): Promise<string> {
    if (!this.encryptedWorkspace) throw new Error('e2ee_signature_unavailable');
    return this.encryptedWorkspace.signScheduleDeclaration(document, manualRunKey);
  }

  /** Encrypted workspaces: the signed intent for an input this machine writes itself, to
   * store with it in the same commit. Ordinary workspaces need none. */
  async signMachineInput(
    input: Parameters<CliE2eeWorkspaceLegacy['signMachineInput']>[0]
  ): Promise<string | undefined> {
    return this.encryptedWorkspace
      ? await this.encryptedWorkspace.signMachineInput(input)
      : undefined;
  }

  async getEncryptedAttachmentToken(): Promise<string> {
    if (!this.encryptedWorkspace?.attachmentToken) throw new Error('e2ee_attachment_unavailable');
    return this.encryptedWorkspace.attachmentToken();
  }

  async holdCatalogFlockDoc(flockDocId: string): Promise<void> {
    await this.catalogSync?.hold(flockDocId);
  }

  async catalogBaselineReady(flockDocId: string | undefined, timeoutMs: number): Promise<boolean> {
    return this.catalogSync ? this.catalogSync.ready(flockDocId, timeoutMs) : true;
  }

  /** Projects the existing reader owner, including daemon calls outside Session ALS. */
  hasWorkspaceCatalogReader(): boolean {
    return this.catalogSync !== undefined;
  }

  /** Past remote receipt for metadata (`undefined`) or a catalog Flock doc. */
  hasPersistedCatalogRemoteState(flockDocId: string | undefined): boolean {
    return (
      this.sqliteRepoStore !== null &&
      hasPersistedCatalogRemoteState(this.sqliteRepoStore.dbPath, flockDocId)
    );
  }

  /** Past remote receipt, not current connectivity or a fresh authorization verdict. */
  hasPersistedWorkspaceCatalog(): boolean {
    return this.hasPersistedCatalogRemoteState(getWorkspaceFlockDocId(this.workspaceId));
  }

  static async create(
    workspaceId: WorkspaceId,
    userId: string,
    logger: Logger,
    options: {
      attachRemoteOnCreate?: boolean;
      attachCloudEphemeralSinks?: boolean;
      /** Daemon-only reader lease; one-shot commands retain explicit sync ownership. */
      keepWorkspaceCatalogJoined?: boolean;
      /**
       * Only the daemon passes `shared-durable`; see `DocumentCursorScope`.
       * The default keeps LoroDoc progress in this process's memory.
       */
      documentCursorScope?: DocumentCursorScope;
      encryptedWorkspace?: Pick<
        CliE2eeWorkspaceLegacy,
        | 'content'
        | 'bucketId'
        | 'refresh'
        | 'close'
        | 'repositoryDirectory'
        | 'attachmentToken'
        | 'signMachineInput'
        | 'signScheduleDeclaration'
        | 'authorizeMachineTarget'
        | 'authorizeSessionTarget'
        | 'requestFeature'
        | 'resolveVerifiedExecutionOriginal'
        | 'attachNativeEngine'
      > &
        Partial<
          Pick<
            CliE2eeWorkspaceLegacy,
            | 'resolveRoostProvider'
            | 'verifyPermissionResponse'
            | 'subscribeEpochReady'
            | 'stopRpc'
            | 'detachNativeEngine'
            | 'status'
            | 'readVerifiedMemberRole'
          >
        >;
      streamsTokens?: CloudStreamsTokenPort | null;
      cloudBilling?: CloudBillingPort | null;
      localMachineId?: MachineId;
      offline?: boolean;
      sessionHistoryFactory?: SessionBackendFactory;
      ownerHistoryRouter?: SessionBackendFactory;
      onStorageWriteFailure?: (error: Error) => void;
      onDuplicateMachineChange?: (duplicate: boolean) => void;
    } = {}
  ): Promise<LoroDocumentManager> {
    // Configure the CLI's global HTTP dispatcher once (proxy/H2/diagnostics). This
    // must run regardless of whether Streams attaches, since all CLI HTTP —
    // message-handler fetches, R2 uploads, and the deferred Streams token/attach
    // path — flows through it. Local-first create otherwise stays offline-capable:
    // the Streams token is fetched only when the remote bridge attaches later
    // (attachRemoteStreamsTransport), not eagerly here.
    installCliHttpGlobalDispatcher({ logger });
    if (options.encryptedWorkspace && !options.encryptedWorkspace.repositoryDirectory)
      throw new Error('e2ee_invalid_input');
    const localMachineId = options.localMachineId;
    if (
      options.documentCursorScope === 'shared-durable' &&
      localMachineId &&
      !options.encryptedWorkspace &&
      !options.streamsTokens &&
      getCliPlatformKind() === 'local' &&
      !usesNativeWorkspaceMeta(false)
    ) {
      await traceAsync(
        logger,
        'startup.rust_local_handoff',
        { workspaceId },
        async () =>
          await importRustLocalWorkspace({ workspaceId, userId, machineId: localMachineId }, logger)
      );
    }
    const cliSqliteRepoStore = await traceAsync(
      logger,
      'startup.loro_sqlite_store',
      { workspaceId },
      async () =>
        await createCliSqliteRepoStore(
          workspaceId,
          options.onStorageWriteFailure,
          options.encryptedWorkspace?.repositoryDirectory
        )
    );
    const createRepoTimeoutMs = readTimeoutEnv('LODY_LORO_CREATE_REPO_TIMEOUT_MS', 30_000);
    const joinMetaTimeoutMs = readTimeoutEnv('LODY_LORO_JOIN_META_TIMEOUT_MS', 30_000);
    const getFlockDocRetentionMs = (flockDocId: string): number | undefined =>
      isCodeCollabFileIndexFlockDocId(flockDocId) ||
      isCodeCollabFileIndexSignalFlockDocId(flockDocId)
        ? CODE_COLLAB_FILE_INDEX_FLOCK_TTL_MS
        : undefined;
    logger.debug(
      `[${workspaceId}] Initializing local-first Loro repo: storageDb=${cliSqliteRepoStore.dbPath}`
    );

    const documentRemoteCursorStore = createDocumentRemoteCursorStore(
      cliSqliteRepoStore,
      options.documentCursorScope ?? 'process',
      options.encryptedWorkspace ? () => options.encryptedWorkspace?.bucketId() : undefined
    );
    let repo: LoroRepo | null = null;
    let presenceRuntime: CliPresenceRuntimeLegacy | null = null;
    let manager: LoroDocumentManager | null = null;
    let nativeMeta: NativeWorkspaceMeta | null = null;
    let nativeCloud: {
      workspace: NativeCloudWorkspace;
      closeTokens: () => Promise<void>;
    } | null = null;
    try {
      const createRepoStartMs = Date.now();
      const encryptedWorkspace = options.encryptedWorkspace;
      const isPlainCloudWorkspace =
        !encryptedWorkspace && (Boolean(options.streamsTokens) || getCliPlatformKind() === 'cloud');
      const attachPlainCloudTransport =
        Boolean(options.streamsTokens) &&
        options.offline !== true &&
        options.attachRemoteOnCreate !== false;
      const plainCloudRemote = isPlainCloudWorkspace
        ? {
            kind: 'cloud' as const,
            ...(attachPlainCloudTransport
              ? {
                  attachNativeEngine: async (
                    client: Parameters<typeof attachNativeCloudWorkspace>[0]['client']
                  ) => {
                    nativeCloud = await LoroDocumentManager.connectNativeCloudWorkspace({
                      client,
                      workspaceId,
                      streamsTokens: options.streamsTokens!,
                      logger,
                    });
                  },
                }
              : {}),
            confirmed: cliLegacyConfirmedVersions(cliSqliteRepoStore, () => LORO_STREAMS_BUCKET_ID),
          }
        : undefined;
      let nativeDeferred = false;
      const native = usesNativeWorkspaceMeta(!!encryptedWorkspace)
        ? await openNativeWorkspaceMeta(
            workspaceId,
            cliSqliteRepoStore.storageAdapter,
            cliSqliteRepoStore.dbPath,
            logger,
            encryptedWorkspace
              ? {
                  kind: 'encrypted',
                  attachNativeEngine: (client, dataDir) =>
                    encryptedWorkspace.attachNativeEngine(client, dataDir, {
                      offline: options.offline === true,
                    }),
                  confirmed: cliLegacyConfirmedVersions(cliSqliteRepoStore, () =>
                    encryptedWorkspace.bucketId()
                  ),
                }
              : plainCloudRemote
          ).catch(async (error: unknown) => {
            if (!isNativeMigrationDeferred(error)) throw error;
            nativeDeferred = true;
            encryptedWorkspace?.detachNativeEngine?.();
            const deferredCloud = nativeCloud as {
              workspace: NativeCloudWorkspace;
              closeTokens: () => Promise<void>;
            } | null;
            nativeCloud = null;
            deferredCloud?.workspace.close();
            await deferredCloud?.closeTokens().catch(() => {});
            logger.warn(
              `[${workspaceId}] Native engine deferred (${(error as Error).message}): ` +
                'this start stays on the legacy path and the next start migrates'
            );
            return undefined;
          })
        : undefined;
      nativeMeta = native?.meta ?? null;
      const repoOptions = {
        storageAdapter: cliSqliteRepoStore.storageAdapter,
        metaPeerPool: nativeMeta ? undefined : cliMetaPeers(cliSqliteRepoStore.dbPath),
        metaDebounceCommitMs: 0,
        // Session metadata (what lists a Session) must reach disk with its history;
        // loro-repo's default 5 s trailing debounce let a crash drop new Sessions.
        metaPersistDebounceMs: 0,
        flockDocRetentionMs: getFlockDocRetentionMs,
        ...(native ? { externalFlockDocs: native.flockDocs, externalDocs: native.docs } : {}),
      };
      const externalMeta = nativeMeta;
      repo = await traceAsync(
        logger,
        'startup.loro_repo_create',
        { workspaceId },
        async () =>
          await withTimeout(
            externalMeta
              ? LoroRepo.createWithExternalMetadata(repoOptions, externalMeta)
              : LoroRepo.create(repoOptions),
            createRepoTimeoutMs,
            `Timeout waiting for LoroRepo.create (workspace=${workspaceId})`
          )
      );
      const createdRepo = repo;
      if (repoOptions.metaPeerPool) await leaseMetaPeer(createdRepo, repoOptions.metaPeerPool);
      // Cloud replicas catch up through their own Streams cursors. During the
      // rollout pause leave the native outbox and markers intact for recovery.
      // Only local-only workspaces depend on write-back for their latest data.
      if (!externalMeta && !nativeDeferred && getCliPlatformKind() === 'local')
        await writeBackNativeWorkspaceMeta(
          workspaceId,
          createdRepo,
          cliSqliteRepoStore.storageAdapter,
          cliSqliteRepoStore.dbPath,
          logger,
          !!options.encryptedWorkspace
        ).catch((error: unknown) => {
          recordNativeEvent('writeBackFailure');
          logger.warn(
            `[${workspaceId}] Native Workspace Meta write-back failed; retrying on next start: ${formatErrorMessage(error)}`
          );
          throw error;
        });
      logger.debug(`[${workspaceId}] LoroRepo created in ${Date.now() - createRepoStartMs}ms`);
      // Presence is produced locally regardless of remote sync so local-first
      // renderers get machine/session liveness over the data plane; the cloud
      // Streams sink is attached later by the remote bridge.
      presenceRuntime = await createCliPresenceRuntimeLegacy(workspaceId, {
        minimal: !!options.encryptedWorkspace,
        onDuplicateMachineChange: options.onDuplicateMachineChange,
      });
      const machineMonitorRuntime = new CliMachineMonitorRuntime({ workspaceId, logger });
      const promptSuggestions = new CliPromptSuggestions(workspaceId, logger);
      // No transport is registered at startup: rooms stay pending/detached
      // while offline, and renderer↔CLI document sync is served out-of-band by
      // the data-plane server engine. The cloud Streams transport is added
      // later by `attachRemoteStreamsTransport`.
      const localLoroDataPlaneServer = createLocalLoroDataPlaneServer(
        createdRepo,
        workspaceId,
        presenceRuntime,
        machineMonitorRuntime,
        promptSuggestions
      );
      const metaSub = externalMeta
        ? null
        : await traceAsync(
            logger,
            'startup.loro_meta_join',
            { workspaceId },
            async () =>
              await withTimeout(
                createdRepo.joinMetaRoom(),
                joinMetaTimeoutMs,
                `Timeout waiting for repo.joinMetaRoom (workspace=${workspaceId})`
              )
          );
      manager = new LoroDocumentManager({
        repo: createdRepo,
        workspaceId,
        userId,
        ...(options.localMachineId ? { localMachineId: options.localMachineId } : {}),
        ...(options.offline ? { offline: true } : {}),
        metaSub,
        externalMetadata: externalMeta !== null,
        logger,
        // Local-only is a healthy state: with no transport registered, nothing
        // needs recovering. The Streams adapter's own status drives this once
        // the remote transport attaches.
        initialTransportStatus: 'connected',
        initialMetaSyncPromise: Promise.resolve(false),
        initialMetaSyncCompleted: false,
        presenceRuntime,
        machineMonitorRuntime,
        promptSuggestions,
        localLoroDataPlaneServer,
        sqliteRepoStore: cliSqliteRepoStore,
        documentRemoteCursorStore,
        documentCursorScope: options.documentCursorScope ?? 'process',
        remoteStreamsAttached: false,
        attachCloudEphemeralSinks: options.attachCloudEphemeralSinks,
        streamsTokens: options.streamsTokens ?? null,
        encryptedWorkspace: options.encryptedWorkspace,
        cloudBilling: options.cloudBilling ?? null,
        sessionHistoryFactory: options.sessionHistoryFactory,
        ownerHistoryRouter: options.ownerHistoryRouter,
      });
      manager.nativeMeta = externalMeta;
      manager.nativeRepoClient = native?.client ?? null;
      manager.nativeCloudWorkspace = nativeCloud;
      if (native?.roost) manager.configureNativeRoost(native.roost);
      if (options.keepWorkspaceCatalogJoined && !externalMeta) {
        manager.catalogSync = new WorkspaceCatalogSyncLegacy(
          createdRepo,
          workspaceId,
          logger,
          options.streamsTokens != null
        );
      }
    } catch (error) {
      const failures: unknown[] = [error];
      try {
        options.encryptedWorkspace?.detachNativeEngine?.();
      } catch (cleanup) {
        failures.push(cleanup);
      }
      try {
        const cloud = nativeCloud as {
          workspace: NativeCloudWorkspace;
          closeTokens: () => Promise<void>;
        } | null;
        cloud?.workspace.close();
        await cloud?.closeTokens();
      } catch (cleanup) {
        failures.push(cleanup);
      }
      try {
        await presenceRuntime?.stop();
      } catch (cleanup) {
        failures.push(cleanup);
      }
      try {
        if (repo) {
          await destroyWorkspaceRepo(repo);
          await nativeMeta?.close();
        } else {
          await nativeMeta?.close();
          cliSqliteRepoStore.sqliteStore.close();
        }
      } catch (closeError) {
        logger.debug(
          `[${workspaceId}] Failed to close SQLite repo store after init failure: ${formatErrorMessage(
            closeError
          )}`
        );
      }
      if (failures.length > 1) {
        const failure = new AggregateError(
          failures,
          'Loro initialization and presence cleanup failed',
          {
            cause: error,
          }
        );
        throw failure;
      }
      throw error;
    }

    if (options.attachRemoteOnCreate === true) {
      // One-shot command path: the caller needs durable cloud sync, so attach
      // failures must surface instead of silently staying local-only. The
      // long-lived daemon path attaches later via the remote bridge.
      try {
        await manager.attachRemoteStreamsTransport();
        // Continues in degraded mode on timeout, so this stays a short wait.
        const syncMetaTimeoutMs = readTimeoutEnv('LODY_LORO_SYNC_META_TIMEOUT_MS', 20_000);
        const synced = await manager.waitUntilMetaSynced({
          timeoutMs: syncMetaTimeoutMs,
          reason: 'create:attach-remote',
        });
        if (!synced) {
          logger.debug(
            `[${workspaceId}] Initial remote meta sync incomplete; continuing in degraded mode`
          );
        }
      } catch (error) {
        await manager
          .cleanUp({ fast: true, preserveSessionStatus: true })
          .catch((cleanupError: unknown) => {
            logger.debug(
              `[${workspaceId}] Failed to clean up manager after remote attach failure: ${formatErrorMessage(
                cleanupError
              )}`
            );
          });
        throw error;
      }
    }
    return manager;
  }

  private readonly attachCloudEphemeralSinks: boolean;

  constructor(options: LoroDocumentManagerOptions) {
    this.repo = options.repo;
    this.workspaceId = options.workspaceId;
    this.userId = options.userId;
    this.localMachineId = options.localMachineId;
    this.offline = options.offline === true;
    this.externalMetadata = options.externalMetadata === true;
    this.logger = options.logger;
    this.localLoroDataPlaneServer = options.localLoroDataPlaneServer ?? null;
    this.sqliteRepoStore = options.sqliteRepoStore ?? null;
    this.documentRemoteCursorStore = options.documentRemoteCursorStore ?? null;
    this.remoteStreamsAttached = options.remoteStreamsAttached ?? false;
    this.attachCloudEphemeralSinks = options.attachCloudEphemeralSinks ?? true;
    this.streamsTokens = options.streamsTokens ?? null;
    this.encryptedWorkspace = options.encryptedWorkspace;
    if (this.encryptedWorkspace) this.roostCloudHistoryDrainBudgetMs = 12_000;
    this.cloudBilling = options.cloudBilling ?? null;
    this.sessionHistoryFactory = options.sessionHistoryFactory;
    this.ownerHistoryRouter = options.ownerHistoryRouter;
    this.remoteStreamsGeneration = this.remoteStreamsAttached ? 1 : 0;
    this.presenceRuntime = options.presenceRuntime ?? null;
    this.machineMonitorRuntime = options.machineMonitorRuntime ?? null;
    this.promptSuggestions = options.promptSuggestions ?? null;
    const initialTransportStatus = options.initialTransportStatus ?? 'disconnected';
    const initialMetaSyncPromise = options.initialMetaSyncPromise ?? Promise.resolve(false);
    const initialMetaSyncCompleted = options.initialMetaSyncCompleted ?? false;
    this.localLoroDataPlaneServer?.setDocRoomJoinHandler((docId) =>
      this.handleLocalDocRoomJoin(docId)
    );
    this.localLoroDataPlaneServer?.setDocRoomLeaveHandler((docId) =>
      this.handleLocalDocRoomLeave(docId)
    );
    this.localLoroDataPlaneServer?.setFlockRoomJoinHandler((flockDocId) =>
      this.handleLocalFlockRoomJoin(flockDocId)
    );
    this.localLoroDataPlaneServer?.setFlockRoomLeaveHandler((flockDocId) =>
      this.handleLocalFlockRoomLeave(flockDocId)
    );
    this.localLoroDataPlaneServer?.setMetaFlockUpdateHandler(() =>
      this.handleLocalMetaFlockUpdate()
    );
    this.localLoroDataPlaneServer?.setFlockRoomUpdateHandler((flockDocId) =>
      this.handleLocalFlockRoomUpdate(flockDocId)
    );
    this.initialMetaSyncPromise = initialMetaSyncPromise.then((completed) => {
      if (completed) {
        this.initialMetaSyncCompleted = true;
      }
      return completed;
    });
    this.initialMetaSyncCompleted = initialMetaSyncCompleted;
    this.connectionRecovery = new LoroConnectionRecoveryController({
      repo: this.repo,
      workspaceId: this.workspaceId,
      logger: this.logger,
      initialMetaSub: options.metaSub,
      externalMetadata: options.externalMetadata,
      initialTransportStatus,
      initialMetaSyncPromise: this.initialMetaSyncPromise,
      initialMetaSyncCompleted,
      onMetaRoomReady: () => {
        this.initialMetaSyncCompleted = true;
      },
    });
    this.machineFlockSync = new MachineFlockSyncCoordinator({
      repo: this.repo,
      workspaceId: this.workspaceId,
      logger: this.logger,
    });
    // Parked-work release, not a rescan: a dirty Machine Flock doc arms no
    // retry timer of its own when there is no transport, so this signal is its
    // ONLY wake-up. It must stay on the unthrottled online edge.
    this.detachMachineFlockMetaRoomSyncedListener = this.connectionRecovery.onStreamsOnline(
      (reason) => {
        this.machineFlockSync.retryDirtyNow(`streams-online:${reason}`);
        if (this.localDataPlaneMetaCloudDirty) {
          this.scheduleLocalDataPlaneMetaCloudSync(`streams-online:${reason}`);
        }
        void this.encryptedWorkspace?.refresh();
      }
    );
    if (options.documentCursorScope === 'shared-durable' && this.sqliteRepoStore) {
      this.sqliteRepoMaintenance = new SqliteRepoMaintenanceLegacy({
        repo: this.repo,
        store: createSqliteRepoMaintenanceStore(
          this.sqliteRepoStore,
          options.documentCursorScope,
          this.encryptedWorkspace ? () => this.encryptedWorkspace?.bucketId() : undefined
        ),
        logger: this.logger,
        isDocActive: (docId) => {
          const sessionId = getSessionIdFromRoomId(docId);
          if (
            sessionId &&
            (this.sessions.has(sessionId) ||
              this.pendingSessionDocs.has(sessionId) ||
              this.sessionDocCleanup.has(sessionId))
          ) {
            return true;
          }
          return this.localDocRoomBridges.has(docId);
        },
      });
    } else {
      this.sqliteRepoMaintenance = null;
    }
  }

  private setTransportStatus(status: TransportConnectionStatus): void {
    this.connectionRecovery.setTransportStatus(status);
  }

  /**
   * Attach/detach can race (remote bridge reconcile vs offline handling), and
   * an attach spans slow network waits (token fetch, transport connect).
   * Serialize both so a detach can't interleave mid-attach and leave the
   * repo transports/presence in a mixed state.
   */
  private runRemoteTransportOp<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.remoteTransportOpQueue.then(fn, fn);
    this.remoteTransportOpQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async attachRemoteStreamsTransport(): Promise<void> {
    await this.runRemoteTransportOp(() => this.attachRemoteStreamsTransportInner());
  }

  private async attachRemoteStreamsTransportInner(): Promise<void> {
    if (this.cleaningUp) throw new Error('document_manager_closing');
    if (this.remoteStreamsAttached) {
      return;
    }
    if (!this.sqliteRepoStore || !this.documentRemoteCursorStore) {
      throw new Error('sqlite_repo_store_unavailable');
    }
    if (!this.streamsTokens) {
      throw new Error('cloud_streams_port_unavailable');
    }

    if (!this.presenceRuntime) throw new Error('presence_owner_unavailable');
    await this.presenceRuntime.retryCleanup();
    if (this.remoteStreamsTokens) {
      await this.remoteStreamsTokens.legacy.retryCleanup();
      await this.remoteStreamsTokens.legacy.close();
      this.remoteStreamsTokens = null;
    }
    const streamsTokens = await this.presenceRuntime.createStreamsTokens(
      this.streamsTokens.createTokenProvider({ workspaceId: this.workspaceId })
    );
    this.remoteStreamsTokens = streamsTokens;
    if (this.encryptedWorkspace) await streamsTokens.legacy.getToken();
    const encryptedBucketId = this.encryptedWorkspace?.bucketId();
    const streamsWebSocketEnabled = resolveCliLoroStreamsWebSocketEnabled(
      undefined,
      process.env.LODY_LORO_STREAMS_WS_ENABLED
    );
    const sharedWebSocketAuth = streamsWebSocketEnabled
      ? createLoroStreamsWebSocketAuth(streamsTokens.legacy.createAuthCallback())
      : undefined;
    const streamsTransport = await createCliStreamsTransport({
      userId: this.userId,
      incompleteRecoveryScope: this.incompleteRecoveryScope,
      incompleteRecoveryStore: createCliIncompleteRecoveryStore(
        this.sqliteRepoStore,
        this.documentRemoteCursorStore instanceof ProcessDocumentRemoteCursorStore
          ? 'process'
          : 'shared-durable'
      ),
      content: this.encryptedWorkspace?.content ?? { mode: 'plaintext' },
      bucketId: encryptedBucketId,
      workspaceId: this.workspaceId,
      webSocketEnabled: streamsWebSocketEnabled,
      webSocketAuth: sharedWebSocketAuth,
      tokenProvider: streamsTokens.legacy,
      repo: this.repo,
      documentRemoteCursorStore: this.documentRemoteCursorStore,
      logger: this.logger,
    }).catch(async (error: unknown) => {
      try {
        await streamsTokens.legacy.close();
        this.remoteStreamsTokens = null;
      } catch (cleanup) {
        const failure = new AggregateError(
          [error, cleanup],
          'Streams preparation and token cleanup failed',
          {
            cause: error,
          }
        );
        throw failure;
      }
      throw error;
    });
    installStreamsDiagnostics();
    const detachStreamsTransportStatusListener = streamsTransport.adapter.onStatusChange(
      (status) => {
        this.logger.debug(`[${this.workspaceId}] Loro streams transport status: ${status}`);
        // With Streams attached, the adapter's own status is the workspace's
        // transport status (there is no other transport on the CLI repo).
        this.setTransportStatus(status);
      }
    );

    try {
      await this.repo.addTransport('streams', streamsTransport.adapter, {
        ephemeral: this.attachCloudEphemeralSinks,
      });
      this.remoteStreamsStatusUnsubscribe = detachStreamsTransportStatusListener;
      // The presence runtime already exists (created at repo init and producing
      // presence locally); attaching the cloud Streams sink additionally mirrors
      // it to the cloud presence stream.
      if (this.attachCloudEphemeralSinks) {
        const presenceAttach = this.presenceRuntime.attachStreams({
          streamsBaseUrl: streamsTransport.gatewayBaseUrl,
          auth: streamsTokens.native.createAuthCallback(),
          shardHostSuffix: streamsTransport.tokenProvider.getShardHostSuffix(),
          webSocketEnabled: streamsWebSocketEnabled,
          webSocketAuth: sharedWebSocketAuth,
          ...(this.encryptedWorkspace
            ? { bucketId: encryptedBucketId, requireExplicitBucketId: true }
            : {}),
        });
        if (this.encryptedWorkspace) {
          // Liveness failure remains unknown and cannot roll back protected document sync.
          await presenceAttach.catch(() => {
            this.logger.warn(
              `[${this.workspaceId}] Presence unavailable; machine status is unknown`
            );
          });
        } else {
          await presenceAttach;
          this.promptSuggestions?.attachStreams({
            streamsBaseUrl: streamsTransport.gatewayBaseUrl,
            auth: streamsTransport.tokenProvider.createAuthCallback(),
            shardHostSuffix: streamsTransport.tokenProvider.getShardHostSuffix(),
            webSocketEnabled: streamsWebSocketEnabled,
            webSocketAuth: sharedWebSocketAuth,
          });
          this.machineMonitorRuntime?.attachStreams({
            streamsBaseUrl: streamsTransport.gatewayBaseUrl,
            auth: streamsTransport.tokenProvider.createAuthCallback(),
            shardHostSuffix: streamsTransport.tokenProvider.getShardHostSuffix(),
            webSocketEnabled: streamsWebSocketEnabled,
            webSocketAuth: sharedWebSocketAuth,
          });
        }
      }
      this.remoteStreamsConfig = {
        streamsBaseUrl: streamsTransport.gatewayBaseUrl,
        ...(encryptedBucketId ? { bucketId: encryptedBucketId } : {}),
        shardHostSuffix: streamsTransport.tokenProvider.getShardHostSuffix(),
        webSocketEnabled: streamsWebSocketEnabled,
        auth: streamsTokens.native.createAuthCallback(),
      };
      if (
        !this.encryptedWorkspace &&
        !this.offline &&
        this.streamsTokens &&
        this.nativeRepoClient &&
        !this.nativeCloudWorkspace
      ) {
        await this.ensureNativeCloudWorkspaceAttached();
      } else {
        void this.nativeCloudWorkspace?.workspace.refresh().catch(() => {});
      }
      this.remoteStreamsAttached = true;
      this.remoteStreamsGeneration += 1;
      this.logger.info(`[${this.workspaceId}] Remote Streams transport attached`);
      // addTransport resolves even when individual rooms failed to attach at
      // the repo level (their bindings sit in 'error', and repo.reconnect does
      // NOT retry those — only binding.rejoin() does). Surface them here; the
      // connection-recovery sweep owns the repair. Diagnostics only, and past
      // the `remoteStreamsAttached` commit point: its own try keeps a throw
      // here from running the rollback below, which would detach the transport
      // while the flag stays set and leave the workspace cloud-dead.
      try {
        this.startRoostCloudHistory();
        const failedRooms = this.repo
          .transportRooms('streams')
          .filter((entry) => entry.subscription.status === 'error');
        if (failedRooms.length > 0) {
          this.logger.warn(
            `[${this.workspaceId}] Streams transport attached with ${failedRooms.length} failed room binding(s): ${failedRooms
              .map((entry) => `${entry.room.kind}:${entry.room.id}`)
              .join(', ')} (recovery sweep will rejoin)`
          );
        }
      } catch (error) {
        this.logger.debug(
          `[${this.workspaceId}] Failed to inspect Streams room bindings after attach: ${formatErrorMessage(error)}`
        );
      }
    } catch (error) {
      detachStreamsTransportStatusListener();
      const failures: unknown[] = [error];
      const detached = await Promise.allSettled([
        this.presenceRuntime?.detachStreams(),
        this.machineMonitorRuntime?.detachStreams(),
        this.promptSuggestions?.detachStreams(),
      ]);
      for (const result of detached) if (result.status === 'rejected') failures.push(result.reason);
      // Registration happens before connect, so remove and close both boundaries.
      for (const cleanup of [
        () => this.repo.removeTransport('streams', { close: true }),
        () => streamsTransport.adapter.close(),
        () => streamsTokens.legacy.close(),
      ]) {
        try {
          await cleanup();
        } catch (failure) {
          failures.push(failure);
        }
      }
      if (failures.length === 1) this.remoteStreamsTokens = null;
      this.remoteStreamsConfig = null;
      this.remoteStreamsStatusUnsubscribe = null;
      // Back to local-only, which is a healthy state (see create()).
      this.setTransportStatus('connected');
      throw failures.length === 1
        ? error
        : new AggregateError(failures, 'Streams attach and cleanup failed', { cause: error });
    }
  }

  async detachRemoteStreamsTransport(): Promise<void> {
    await this.runRemoteTransportOp(() => this.detachRemoteStreamsTransportInner());
  }

  private async detachRemoteStreamsTransportInner(): Promise<void> {
    if (!this.remoteStreamsAttached) {
      return;
    }
    this.remoteStreamsAttached = false;
    this.remoteStreamsConfig = null;
    this.remoteStreamsGeneration += 1;
    this.remoteStreamsStatusUnsubscribe?.();
    this.remoteStreamsStatusUnsubscribe = null;
    // Keep local production alive, but revoke cloud sinks before their shared token owner.
    const failures: unknown[] = [];
    const detached = await Promise.allSettled([
      this.pauseRoostCloudHistory(),
      this.presenceRuntime?.detachStreams(),
      this.machineMonitorRuntime?.detachStreams(),
      this.promptSuggestions?.detachStreams(),
    ]);
    for (const result of detached) if (result.status === 'rejected') failures.push(result.reason);
    try {
      await this.repo.removeTransport('streams', { close: true });
    } catch (error) {
      failures.push(error);
    }
    if (this.remoteStreamsTokens) {
      try {
        await this.remoteStreamsTokens.legacy.close();
        this.remoteStreamsTokens = null;
      } catch (error) {
        failures.push(error);
      }
    }
    this.setTransportStatus('connected');
    if (failures.length)
      throw failures.length === 1
        ? failures[0]
        : new AggregateError(failures, 'Streams detach cleanup failed');
    this.logger.info(`[${this.workspaceId}] Remote Streams transport detached`);
  }

  /**
   * Persist all pending repo changes to the CLI's local SQLite store.
   *
   * This is a local durability barrier, not a cloud-synchronization barrier.
   * Domain workflows that must survive process exit should await it; cloud
   * convergence remains owned by the attached Streams transport.
   */
  async persistPendingChanges(reason: LoroRepoPersistReason): Promise<void> {
    const startedAt = Date.now();
    this.logger.trace(`[${this.workspaceId}] Loro repo flush started (reason=${reason})`);
    await withSlowOperationWarning(
      this.repo.flush(),
      this.logger,
      `loro-repo.flush(${reason})`,
      this.workspaceId
    );
    // A healthy flush lands in a few milliseconds, so only a flush slow enough
    // to be worth investigating reaches the default file sink. A flush that hangs instead of returning is
    // still reported by withSlowOperationWarning above.
    const durationMs = Date.now() - startedAt;
    const completed = `[${this.workspaceId}] Loro repo flush completed (reason=${reason} duration=${durationMs}ms)`;
    if (durationMs >= LORO_REPO_FLUSH_SLOW_LOG_MS) {
      this.logger.debug(completed);
    } else {
      this.logger.trace(completed);
    }
  }

  /**
   * The push-based data-plane engine that serves renderer↔CLI document sync for
   * this workspace. The CLI socket server routes client connections to it.
   */
  getLocalLoroDataPlaneServer(): LocalLoroDataPlaneServerLegacy | null {
    return this.localLoroDataPlaneServer;
  }

  /**
   * THE ONLY PLACE THE CLI MAY CALL `repo.unloadDoc`.
   *
   * `unloadDoc` evicts the doc from the repo's instance cache, so the next
   * `openPersistedDoc` returns a DIFFERENT `LoroDoc`. Anything still holding the
   * old instance keeps reading and writing an orphan. The local data plane is
   * exactly such a holder: a doc room resolves its `LoroDoc` once and keeps it
   * for as long as a renderer stays subscribed, so an unaccompanied unload
   * silently severs renderer↔CLI sync in both directions (observed: a
   * GC-evicted session whose next user turn never reached the CLI, so
   * `TurnHistoryGate` held the whole reply for its full 20s timeout).
   *
   * Invalidating AFTER the unload is deliberate: doing it before leaves a window
   * where a racing join re-opens the doc into the repo cache just in time for
   * the eviction to strand it again — and that failure is silent, whereas
   * updates lost in the window here are re-uploaded by the peer's next join
   * reconciliation.
   *
   * Route every new unload through here. `tests/loro-doc-unload-data-plane-integration.test.ts`
   * fails the build if another `repo.unloadDoc` call site appears.
   */
  async unloadDocRoom(docId: string): Promise<void> {
    await this.repo.unloadDoc(docId);
    this.localLoroDataPlaneServer?.invalidateDocRoom(docId);
    this.logger.debug(`[${this.workspaceId}] Unloaded doc ${docId} and invalidated its local room`);
  }

  private isTransientDocOwned(docId: string, sessionId: SessionId | null): boolean {
    return (
      this.cleaningUp ||
      (sessionId !== null &&
        (this.sessions.has(sessionId) || this.pendingSessionDocs.has(sessionId))) ||
      this.localDocRoomBridges.has(docId) ||
      this.localRendererDocRooms.has(docId)
    );
  }

  async releaseTransientDoc(docId: string): Promise<void> {
    const sessionId = getSessionIdFromRoomId(docId);
    if (this.isTransientDocOwned(docId, sessionId)) {
      return;
    }
    await this.withLocalDocOwnership(docId, async () => {
      if (this.isTransientDocOwned(docId, sessionId)) {
        return;
      }
      try {
        await this.unloadDocRoom(docId);
      } catch (error) {
        if (error instanceof ResourceBusyError) return;
        throw error;
      }
    });
  }

  /** Capture a remote confirmation boundary without treating local-only as disconnected. */
  getRemoteStreamsGeneration(): number | undefined {
    return this.remoteStreamsAttached ? this.remoteStreamsGeneration : undefined;
  }

  isTransportConnected(): boolean {
    return this.connectionRecovery.isTransportConnected();
  }

  isTransportRecovering(): boolean {
    return this.connectionRecovery.isRecovering();
  }

  getConnectedRoomCount(): number {
    return this.sessions.size;
  }

  hasCompletedInitialMetaSync(): boolean {
    return this.initialMetaSyncCompleted;
  }

  async waitForInitialMetaSync(options: { timeoutMs?: number } = {}): Promise<boolean> {
    if (this.initialMetaSyncCompleted) {
      return true;
    }

    const timeoutMs = options.timeoutMs ?? 0;
    if (timeoutMs <= 0) {
      return await this.initialMetaSyncPromise;
    }

    const timeoutMessage = `Timeout waiting for initial meta sync (workspace=${this.workspaceId})`;
    try {
      return await withTimeout(this.initialMetaSyncPromise, timeoutMs, timeoutMessage);
    } catch (error) {
      if (error instanceof Error && error.message === timeoutMessage) {
        return false;
      }
      throw error;
    }
  }

  resumeTonboStreams(): void {
    if (this.cleaningUp || !this.remoteStreamsAttached) return;
    if (!this.connectionRecovery.resumeMetaStream()) return;
    void this.remoteStreamsTokens?.legacy.getToken().catch(() => {});
  }

  /**
   * Trigger transport reconnect to recover rooms that may have entered "disconnected"
   * state (e.g. after network interruption or system sleep).
   */
  async reconnectTransport(): Promise<void> {
    await this.connectionRecovery.reconnect('manual');
  }

  /**
   * Expensive recovery signal ("rescan the workspace index"). Rate-limited by
   * the recovery controller. For "release work parked while offline", use
   * {@link onStreamsOnline} instead.
   */
  onMetaRoomSynced(listener: MetaRoomSyncedListener): () => void {
    return this.connectionRecovery.onMetaRoomSynced(listener);
  }

  /** Cheap, unthrottled "the Streams plane is usable again" signal. */
  onStreamsOnline(listener: StreamsOnlineListener): () => void {
    return this.connectionRecovery.onStreamsOnline(listener);
  }

  async waitUntilMetaSynced(
    options: { timeoutMs?: number; reason?: string } = {}
  ): Promise<boolean> {
    return await this.connectionRecovery.waitUntilMetaSynced(options);
  }

  // Sync-or-throw semantics under native multi-transport: with the single
  // routed 'streams' transport attached, `repo.sync()` rethrows the original
  // failure, preserving the throw-on-failure contract below. With ZERO
  // transports attached (offline, nothing registered) `repo.sync()` resolves
  // vacuously — same as the old local placeholder member, so parity holds.
  async syncMetaOrThrow(
    options: { timeoutMs?: number; reason?: string; requireRemoteConfirmation?: boolean } = {}
  ): Promise<void> {
    const reason = options.reason ?? 'explicit-sync';
    const timeoutMs =
      options.timeoutMs ??
      readTimeoutEnv('LODY_LORO_SYNC_META_TIMEOUT_MS', SYNC_CONFIRMATION_TIMEOUT_MS);
    const timeoutMessage = `Timeout waiting for workspace metadata sync (workspace=${this.workspaceId})`;

    try {
      const generation = this.remoteStreamsGeneration;
      const report = await withTimeout(
        this.repo.sync({ scope: 'meta' }),
        timeoutMs,
        timeoutMessage
      );
      if (options.requireRemoteConfirmation) {
        if (!report.ok) throw new RepoSyncError(report);
        if (this.streamsTokens !== null || this.remoteStreamsGeneration > 0) {
          if (
            !report.transports.some(
              (transport) => transport.transportId === 'streams' && transport.ok
            )
          ) {
            throw new Error('No remote Streams route confirmed metadata synchronization');
          }
          if (!this.remoteStreamsAttached || generation !== this.remoteStreamsGeneration) {
            throw new Error('Remote Streams transport changed during metadata synchronization');
          }
        }
      }
      this.initialMetaSyncCompleted = true;
    } catch (error) {
      throw new Error(`Workspace metadata sync failed (${reason}): ${formatErrorMessage(error)}`, {
        cause: error,
      });
    }
  }

  async syncDocOrThrow(
    docId: string,
    options: { timeoutMs?: number; reason?: string; retainLoadedDocs?: boolean } = {}
  ): Promise<void> {
    const reason = options.reason ?? 'explicit-sync';
    const timeoutMs =
      options.timeoutMs ??
      readTimeoutEnv('LODY_LORO_SYNC_DOC_TIMEOUT_MS', SYNC_CONFIRMATION_TIMEOUT_MS);
    const timeoutMessage = `Timeout waiting for document sync (doc=${docId})`;
    let syncSettled = false;
    const sync = (signal?: AbortSignal) =>
      this.repo
        .sync({ scope: 'doc', docIds: [docId], ...(signal ? { signal } : {}) })
        .finally(() => {
          syncSettled = true;
        });
    const read =
      timeoutMs > 0 && this.documentRemoteCursorStore instanceof ProcessDocumentRemoteCursorStore
        ? new DocumentReadDeadline(
            getLoroStreamIdForDocId(this.workspaceId, docId),
            timeoutMs,
            timeoutMessage,
            options.timeoutMs
          ).start(sync)
        : undefined;
    const syncPromise = read?.raw ?? sync();
    const releasePromise =
      options.retainLoadedDocs === false
        ? syncPromise.then(
            () => this.releaseTransientDoc(docId),
            () =>
              this.releaseTransientDoc(docId).catch((releaseError) => {
                this.logger.debug(
                  `[${this.workspaceId}] Transient doc release after failed sync failed for ${docId}: ${formatErrorMessage(releaseError)}`
                );
              })
          )
        : null;
    if (releasePromise) {
      releasePromise.catch((error) => {
        this.logger.debug(
          `[${this.workspaceId}] Deferred transient doc release failed for ${docId}: ${formatErrorMessage(error)}`
        );
      });
    }

    const deadline = Date.now() + timeoutMs;
    try {
      await (read?.wait ?? withTimeout(syncPromise, timeoutMs, timeoutMessage));
      if (this.nativeRoost) {
        const sessionId = getSessionIdFromRoomId(docId);
        if (sessionId) {
          const meta = await this.repo.getDocMeta(docId);
          const sessionMeta = !isLoroRepoDocDeleted(meta)
            ? (meta?.meta as Partial<SessionMeta> | undefined)
            : undefined;
          if (
            sessionMeta?.historyBackend === 'roost' &&
            !this.isRemotePlaintextSessionMeta(sessionMeta)
          ) {
            const remainingMs =
              read && options.timeoutMs === undefined
                ? timeoutMs
                : Math.max(1, deadline - Date.now());
            await this.pullNativeRoostHistoryOrThrow(sessionId, {
              timeoutMs: remainingMs,
              reason,
            });
          }
        }
      }
    } catch (error) {
      reportIfLoroMemoryLimit(error);
      throw new Error(
        `Document sync failed for ${docId} (${reason}): ${formatErrorMessage(error)}`,
        {
          cause: error,
        }
      );
    } finally {
      if (releasePromise && syncSettled) {
        await releasePromise;
      }
    }
  }

  async syncRemoteDocOrThrow(
    docId: string,
    options: { timeoutMs?: number; reason?: string; retainLoadedDocs?: boolean } = {}
  ): Promise<void> {
    if (!this.remoteStreamsAttached) {
      throw new Error(`Remote Streams transport is not attached (doc=${docId})`);
    }
    const generation = this.remoteStreamsGeneration;
    await this.syncDocOrThrow(docId, options);
    if (!this.remoteStreamsAttached || this.remoteStreamsGeneration !== generation) {
      throw new Error(`Remote Streams transport changed during document sync (doc=${docId})`);
    }
  }

  /**
   * Concurrent callers for the SAME document share one round trip. A batch of
   * sessions starting together (dispatch drain, `session_create_many`) asks for
   * the identical workspace Flock doc at the same moment, and N syncs of one
   * document buy nothing but N timeout budgets. Each caller still applies its
   * OWN timeout to the shared attempt, and a stalled sync is not piled onto —
   * the same rule `machine-flock-sync-coordinator` already applies per machine.
   */
  async syncFlockDocOrThrow(
    flockDocId: string,
    options: {
      timeoutMs?: number;
      reason?: string;
      /** Require evidence for catalog-dependent validation, not ordinary local-cache reads. */
      requireRemoteConfirmation?: boolean;
      retainLoadedDocs?: boolean;
    } = {}
  ): Promise<void> {
    const reason = options.reason ?? 'explicit-sync';
    const timeoutMs =
      options.timeoutMs ??
      readTimeoutEnv('LODY_LORO_SYNC_MACHINE_FLOCK_TIMEOUT_MS', SYNC_CONFIRMATION_TIMEOUT_MS);
    const timeoutMessage = `Timeout waiting for Flock document sync (doc=${flockDocId})`;

    if (this.nativeRepoClient && isNativeFlockDocId(this.workspaceId, flockDocId)) {
      const hasRemote =
        nativeNamespaceRemote(this.nativeRepoClient, this.workspaceId) !== undefined;
      if (!hasRemote) {
        if (
          options.requireRemoteConfirmation &&
          (this.streamsTokens !== null || this.remoteStreamsGeneration > 0)
        ) {
          throw new FlockSyncUnavailableError({
            message: 'No remote Streams route confirmed Flock synchronization',
            reason: 'no-route',
          });
        }
        return;
      }
      await this.repo.openFlockDoc(flockDocId);
      const pulled = await pullNativeRooms(
        this.nativeRepoClient,
        this.workspaceId,
        [{ kind: 'flock', id: flockDocId }],
        timeoutMs
      );
      if (!pulled) {
        throw new FlockSyncUnavailableError({
          message: `Flock document sync failed for ${flockDocId} (${reason}): native pull did not complete`,
          reason: 'no-route',
        });
      }
      return;
    }

    let activeSync = this.activeFlockDocSyncs.get(flockDocId);
    if (!activeSync) {
      const generation = this.remoteStreamsGeneration;
      const started: Promise<RepoSyncReport> = this.repo
        .sync({
          scope: 'doc',
          flockDocIds: [flockDocId],
          ...(options.retainLoadedDocs !== undefined
            ? { retainLoadedDocs: options.retainLoadedDocs }
            : {}),
        })
        .finally(() => {
          if (this.activeFlockDocSyncs.get(flockDocId)?.promise === started) {
            this.activeFlockDocSyncs.delete(flockDocId);
          }
        });
      activeSync = { generation, promise: started };
      this.activeFlockDocSyncs.set(flockDocId, activeSync);
    }

    try {
      const report = await withTimeout(
        activeSync.promise,
        timeoutMs,
        new FlockSyncTimeoutError(timeoutMessage)
      );
      if (options.requireRemoteConfirmation) {
        // Validation belongs to each waiter: strict and ordinary reads can share
        // the round trip without changing each other's local-cache behavior.
        if (!report.ok) throw new RepoSyncError(report);
        // A local-only repo is authoritative without a remote route. A manager
        // with the cloud capability (or a previously attached remote) must prove
        // that Streams participated in this attempt and has not been replaced.
        if (this.streamsTokens !== null || this.remoteStreamsGeneration > 0) {
          if (
            !report.transports.some(
              (transport) => transport.transportId === 'streams' && transport.ok
            )
          ) {
            throw new FlockSyncUnavailableError({
              message: 'No remote Streams route confirmed Flock synchronization',
              reason: 'no-route',
            });
          }
          if (
            !this.remoteStreamsAttached ||
            this.remoteStreamsGeneration !== activeSync.generation
          ) {
            throw new FlockSyncUnavailableError({
              message: 'Remote Streams transport changed during Flock synchronization',
              reason: 'transport-changed',
            });
          }
        }
      }
    } catch (error) {
      reportIfLoroMemoryLimit(error);
      throw new Error(
        `Flock document sync failed for ${flockDocId} (${reason}): ${formatErrorMessage(error)}`,
        { cause: error }
      );
    }
  }

  /** Observation of the machine catalog already owned by the runtime. */
  peekLocalProjectRootPath(
    machineId: MachineId,
    localProjectId: import('@lody/shared').LocalProjectId
  ): string | null {
    return this.machineFlockSync.peekLocalProjectRootPath(machineId, localProjectId);
  }

  async syncMachineFlockDoc(
    machineId: MachineId,
    options: { timeoutMs?: number; reason?: string; scheduleRetry?: boolean } = {}
  ): Promise<boolean> {
    return await this.machineFlockSync.syncNow(machineId, {
      ...options,
      reason: options.reason ?? 'explicit-sync',
      scheduleRetry: options.scheduleRetry ?? true,
    });
  }

  markMachineFlockDocDirty(
    machineId: MachineId,
    options: { reason?: string; timeoutMs?: number; resetBackoff?: boolean } = {}
  ): void {
    this.machineFlockSync.markDirty(machineId, options);
  }

  ensureMachineFlockDocJoined(machineId: MachineId, options: { reason?: string } = {}): void {
    void this.machineFlockSync.ensureJoined(machineId, options).catch((error: unknown) => {
      this.logger.debug(
        `[${this.workspaceId}] Failed to join Machine Flock room (machine=${machineId} reason=${
          options.reason ?? 'ensure-joined'
        }): ${formatErrorMessage(error)}`
      );
    });
  }

  private async destroyRepo(options: { fast?: boolean }): Promise<void> {
    const nativeMeta = this.nativeMeta;
    const repoDestroyPromise = destroyWorkspaceRepo(this.repo).finally(() =>
      nativeMeta?.close().catch((error: unknown) => {
        this.logger.debug(
          `[${this.workspaceId}] Native Meta observation release failed: ${formatErrorMessage(error)}`
        );
      })
    );
    if (!options.fast) {
      await repoDestroyPromise;
      return;
    }

    const destroyTimeoutMs = readTimeoutEnv('LODY_LORO_DESTROY_TIMEOUT_MS', 1_000);
    const timeoutMessage = `Timeout waiting for repo.destroy (workspace=${this.workspaceId})`;

    try {
      await withTimeout(repoDestroyPromise, destroyTimeoutMs, timeoutMessage);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== timeoutMessage) {
        throw error;
      }

      this.logger.debug(
        `[${this.workspaceId}] Repo destroy timed out after ${destroyTimeoutMs}ms during fast cleanup`
      );
    }
  }

  private pendingSessionDocs = new Map<SessionId, Promise<SessionDocument>>();
  private readonly localDocRoomHydrateQueue = new ConcurrentQueue<string>(4);
  private readonly localDocOwnershipChains = new Map<string, Promise<void>>();
  private localDocRoomBridgeGeneration = 0;
  private cleaningUp = false;
  private localDocRoomBridges = new Map<
    string,
    {
      sub: RepoRoomSubscription | null;
      cancel: () => void;
      canceled: Promise<void>;
      /** A read already waited its full bound for this room's first sync. */
      syncWaitExpired?: boolean;
    }
  >();
  private localFlockRoomBridges = new Map<
    string,
    {
      sub: RepoRoomSubscription | null;
    }
  >();
  /** Doc rooms a local renderer currently subscribes to; their docs stay loaded. */
  private readonly localRendererDocRooms = new Set<string>();

  private handleLocalDocRoomJoin(docId: string): void {
    this.localRendererDocRooms.add(docId);
    const sessionId = getSessionIdFromRoomId(docId);
    if (
      !sessionId ||
      this.cleaningUp ||
      this.sessions.has(sessionId) ||
      this.pendingSessionDocs.has(sessionId) ||
      this.localDocRoomBridges.has(docId)
    ) {
      return;
    }

    let cancel!: () => void;
    const canceled = new Promise<void>((resolve) => {
      cancel = resolve;
    });
    const bridge = { sub: null as RepoRoomSubscription | null, cancel, canceled };
    const generation = this.localDocRoomBridgeGeneration;
    this.localDocRoomBridges.set(docId, bridge);

    void this.localDocRoomHydrateQueue
      .enqueue(
        docId,
        async () =>
          await this.withLocalDocOwnership(docId, async () => {
            if (
              this.cleaningUp ||
              generation !== this.localDocRoomBridgeGeneration ||
              this.localDocRoomBridges.get(docId) !== bridge ||
              this.sessions.has(sessionId) ||
              this.pendingSessionDocs.has(sessionId)
            ) {
              return;
            }

            let sub: RepoRoomSubscription | null = null;
            let timer: NodeJS.Timeout | undefined;
            const bound = new Promise<'stop'>((resolve) => {
              timer = setTimeout(() => resolve('stop'), TRANSIENT_DOC_ROOM_RETAIN_MS);
              timer.unref?.();
            });
            const canceled = bridge.canceled.then(() => 'stop' as const);
            try {
              const joinPromise = this.repo.joinDocRoom(docId);
              void joinPromise.catch(() => {});
              const joined = await Promise.race([
                joinPromise.then((room) => ({ kind: 'joined' as const, room })),
                canceled.then((stop) => ({ kind: stop })),
                bound.then((stop) => ({ kind: stop })),
              ]);
              if (joined.kind === 'stop') {
                void joinPromise.then(
                  (lateSub) => {
                    lateSub.unsubscribe();
                  },
                  () => {}
                );
                return;
              }
              sub = joined.room;
              if (
                this.cleaningUp ||
                generation !== this.localDocRoomBridgeGeneration ||
                this.localDocRoomBridges.get(docId) !== bridge ||
                this.sessions.has(sessionId) ||
                this.pendingSessionDocs.has(sessionId)
              ) {
                return;
              }
              bridge.sub = sub;
              // One cloud reconciliation is sufficient. A later active turn is
              // owned by SessionDispatchWatcher/SessionDocument; keeping this raw
              // subscription forever would recreate the historical-room leak.
              await Promise.race([streamsRoomBinding(sub).firstSyncedWithRemote, canceled, bound]);
            } catch (error: unknown) {
              this.logger.debug(
                `[${sessionId}] Local data-plane session cloud reconcile failed: ${formatErrorMessage(error)}`
              );
            } finally {
              clearTimeout(timer);
              sub?.unsubscribe();
              if (this.localDocRoomBridges.get(docId) === bridge) {
                this.localDocRoomBridges.delete(docId);
              }
            }
          })
      )
      .catch((error: unknown) => {
        this.logger.debug(
          `[${sessionId}] Local data-plane session cloud reconcile queue failed: ${formatErrorMessage(error)}`
        );
      });
  }

  private handleLocalDocRoomLeave(docId: string): void {
    this.localRendererDocRooms.delete(docId);
    const sessionId = getSessionIdFromRoomId(docId);
    if (!sessionId || this.cleaningUp) {
      return;
    }
    this.cancelLocalDocRoomBridge(docId);
    const generation = this.localDocRoomBridgeGeneration;
    void this.localDocRoomHydrateQueue
      .enqueue(
        docId,
        async () =>
          await this.withLocalDocOwnership(docId, async () => {
            if (
              this.cleaningUp ||
              generation !== this.localDocRoomBridgeGeneration ||
              this.sessions.has(sessionId) ||
              this.pendingSessionDocs.has(sessionId) ||
              this.localDocRoomBridges.has(docId) ||
              this.localRendererDocRooms.has(docId)
            ) {
              return;
            }
            await this.unloadDocRoom(docId);
          })
      )
      .catch((error: unknown) => {
        this.logger.debug(
          `[${sessionId}] Failed to release local data-plane session doc: ${formatErrorMessage(error)}`
        );
      });
  }

  private withLocalDocOwnership<T>(docId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.localDocOwnershipChains.get(docId) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(task);
    const chain = result.then(
      () => undefined,
      () => undefined
    );
    this.localDocOwnershipChains.set(docId, chain);
    void chain.finally(() => {
      if (this.localDocOwnershipChains.get(docId) === chain) {
        this.localDocOwnershipChains.delete(docId);
      }
    });
    return result;
  }

  private cancelLocalDocRoomBridge(docId: string): void {
    const bridge = this.localDocRoomBridges.get(docId);
    if (!bridge) {
      return;
    }
    this.localDocRoomBridges.delete(docId);
    bridge.cancel();
    bridge.sub?.unsubscribe();
  }

  private handleLocalFlockRoomJoin(flockDocId: string): void {
    this.ensureFlockDocHydratedForLocalJoin(flockDocId);
  }

  private handleLocalFlockRoomLeave(flockDocId: string): void {
    const bridge = this.localFlockRoomBridges.get(flockDocId);
    if (!bridge) {
      return;
    }
    bridge.sub?.unsubscribe();
    this.localFlockRoomBridges.delete(flockDocId);
  }

  private handleLocalMetaFlockUpdate(): void {
    this.localDataPlaneMetaCloudDirty = true;
    this.scheduleLocalDataPlaneMetaCloudSync('local-data-plane-update');
  }

  private scheduleLocalDataPlaneMetaCloudSync(reason: string): void {
    if (
      this.cleaningUp ||
      this.repo.destroyed ||
      this.externalMetadata ||
      !this.remoteStreamsAttached
    ) {
      return;
    }
    if (this.localDataPlaneMetaCloudSyncInFlight) {
      return;
    }
    let hadFailure = false;
    const syncPromise = (async () => {
      while (
        this.localDataPlaneMetaCloudDirty &&
        !this.cleaningUp &&
        !this.repo.destroyed &&
        !this.externalMetadata &&
        this.remoteStreamsAttached
      ) {
        this.localDataPlaneMetaCloudDirty = false;
        const generation = this.remoteStreamsGeneration;
        try {
          const timeoutMs = readTimeoutEnv(
            'LODY_LORO_SYNC_META_TIMEOUT_MS',
            SYNC_CONFIRMATION_TIMEOUT_MS
          );
          const report = await withTimeout(
            this.repo.sync({ scope: 'meta' }),
            timeoutMs,
            `Timeout waiting for local data-plane metadata cloud sync (workspace=${this.workspaceId})`
          );
          const streamsOk =
            report.ok &&
            this.remoteStreamsAttached &&
            generation === this.remoteStreamsGeneration &&
            report.transports.some(
              (transport) => transport.transportId === 'streams' && transport.ok
            );
          if (!streamsOk) {
            hadFailure = true;
            this.localDataPlaneMetaCloudDirty = true;
            break;
          }
        } catch (error) {
          hadFailure = true;
          this.localDataPlaneMetaCloudDirty = true;
          this.logger.debug(
            `[${this.workspaceId}] Local data-plane metadata cloud sync failed (${reason}): ${formatErrorMessage(
              error
            )}`
          );
          break;
        }
      }
    })().finally(() => {
      if (this.localDataPlaneMetaCloudSyncInFlight === syncPromise) {
        this.localDataPlaneMetaCloudSyncInFlight = null;
      }
      if (
        !hadFailure &&
        this.localDataPlaneMetaCloudDirty &&
        !this.cleaningUp &&
        !this.repo.destroyed &&
        !this.externalMetadata &&
        this.remoteStreamsAttached
      ) {
        this.scheduleLocalDataPlaneMetaCloudSync('pending-dirty');
      }
    });
    this.localDataPlaneMetaCloudSyncInFlight = syncPromise;
  }

  private handleLocalFlockRoomUpdate(flockDocId: string): void {
    if (this.cleaningUp || this.repo.destroyed) {
      return;
    }
    const parsed = parseMachineFlockDocId(flockDocId);
    if (parsed && parsed.workspaceId === this.workspaceId) {
      this.markMachineFlockDocDirty(parsed.machineId, { reason: 'local-data-plane-update' });
    }
  }

  // Cloud hydrate for a renderer-joined flock room. Background data relay only:
  // the CLI's cloud room status is NEVER pushed to the renderer as local room
  // health — offline, the local room stays healthy and this hydrate simply
  // fails/retries in the background (specs/local-first-two-plane.md).
  private ensureFlockDocHydratedForLocalJoin(flockDocId: string): void {
    const existing = this.localFlockRoomBridges.get(flockDocId);
    if (existing) {
      return;
    }

    const bridge = {
      sub: null as RepoRoomSubscription | null,
    };
    this.localFlockRoomBridges.set(flockDocId, bridge);

    void this.repo
      .joinFlockDocRoom(flockDocId)
      .then((sub) => {
        if (this.localFlockRoomBridges.get(flockDocId) !== bridge) {
          sub.unsubscribe();
          return;
        }
        bridge.sub = sub;
        // Binding, not classic: while no transport is attached this must stay
        // pending (and resolve after a later attach) instead of throwing.
        void streamsRoomBinding(sub).firstSyncedWithRemote.catch((error: unknown) => {
          this.logger.debug(
            `[${this.workspaceId}] Local data-plane Flock room cloud sync failed: flockDocId=${flockDocId} error=${formatErrorMessage(
              error
            )}`
          );
        });
      })
      .catch((error: unknown) => {
        if (this.localFlockRoomBridges.get(flockDocId) !== bridge) {
          return;
        }
        this.logger.debug(
          `[${this.workspaceId}] Local data-plane Flock room cloud join failed: flockDocId=${flockDocId} error=${formatErrorMessage(
            error
          )}`
        );
        this.localFlockRoomBridges.delete(flockDocId);
      });
  }

  private assertHistoryBackend(backend: SessionHistoryBackendKind | undefined): void {
    if (
      this.encryptedWorkspace &&
      backend &&
      backend !== 'loro' &&
      (backend !== 'roost' || !this.encryptedWorkspace.repositoryDirectory)
    )
      throw new Error('e2ee_history_backend_unavailable');
  }

  private trackTransientSessionOp<T>(op: () => Promise<T>): Promise<T> {
    if (this.cleaningUp) {
      return Promise.reject(new Error('Workspace document manager is closing'));
    }
    const promise = Promise.resolve().then(op);
    this.activeTransientSessionOps.add(promise);
    void promise.then(
      () => this.activeTransientSessionOps.delete(promise),
      () => this.activeTransientSessionOps.delete(promise)
    );
    return promise;
  }

  /**
   * A one-shot CLI can commit to the same SQLite store while the daemon has
   * the room open. Merge the original operations, never reconstruct a second
   * input from an RPC payload. A later Streams replay is then idempotent.
   */
  async recoverPersistedUserTurn(
    sessionDoc: SessionDocument,
    userTurnId: string,
    signal?: AbortSignal
  ): Promise<SessionTurn | undefined> {
    const { sessionId, roomId } = sessionDoc;
    const current = () =>
      !signal?.aborted &&
      !this.cleaningUp &&
      this.peekSessionDoc(sessionId) === sessionDoc &&
      !this.isSessionDocCleaning(sessionId);
    const userTurn = (read: SessionTurnRead) =>
      read.state === 'ready' && read.turn.role === 'user' ? read.turn : undefined;
    const backend = sessionDoc.getSessionBackend();
    if (!current() || !backend || this.isEncryptedWorkspace()) return;
    const existing = await backend.readTurn(userTurnId);
    if (!current()) return;
    if (existing.state !== 'missing') return userTurn(existing);

    const live = sessionDoc.handle?.doc;
    if (!live || backend.kind !== 'loro' || this.externalMetadata || !this.sqliteRepoStore) return;
    const update = readDurableUpdate(this.sqliteRepoStore, roomId, live, (snapshot) => {
      const reader = createLoroSessionData({ sessionId, doc: snapshot });
      try {
        return !!userTurn(reader.history.readTurn(userTurnId));
      } finally {
        reader.dispose();
      }
    });
    if (!update) return;
    live.import(update);
    const merged = userTurn(await backend.readTurn(userTurnId));
    if (!current() || !merged) return;
    // An import wakes the renderer, but is not a local edit for the Streams
    // subscription. Reconcile the live room against its remote frontier.
    if (this.remoteStreamsAttached) {
      void this.syncRemoteDocOrThrow(roomId, {
        reason: 'cli-history-handoff',
        retainLoadedDocs: true,
      }).catch((error) =>
        this.logger.warn('Session history handoff sync deferred: ' + formatErrorMessage(error))
      );
    }
    return merged;
  }

  async getOrCreateSessionDoc(
    sessionId: SessionId,
    options: { historyBackend?: SessionHistoryBackendKind; skipAutoRead?: boolean } = {}
  ): Promise<SessionDocument> {
    if (this.cleaningUp) {
      throw new Error('Workspace document manager is closing');
    }
    this.assertHistoryBackend(options.historyBackend);
    const docId = getSessionRoomId(sessionId);
    // An activated SessionDocument owns the live cloud room from here on. Stop
    // any one-shot renderer reconciliation without unloading the shared doc.
    this.cancelLocalDocRoomBridge(docId);
    const existing = this.sessions.get(sessionId);
    if (existing && (existing.isDestroyed || this.sessionDocCleanup.has(sessionId))) {
      try {
        await withTimeout(
          this.cleanSessionDoc(sessionId),
          1_000,
          `Session ${sessionId} cleanup still pending`
        );
      } catch (error) {
        this.logger.warn(
          `[${sessionId}] Session document cleanup retry failed: ${formatErrorMessage(error)}`
        );
        // A failed backend disposal can still own a writer. Retry next time;
        // only a released backend permits a new wrapper on the same storage.
        if (this.sessionDocCleanup.has(sessionId) || existing.getSessionBackend()) throw error;
        if (this.sessions.get(sessionId) === existing) this.sessions.delete(sessionId);
      }
      // Concurrent callers share both cleanup and the normal initialization below.
      return this.getOrCreateSessionDoc(sessionId, options);
    }
    if (existing) {
      this.sessionDocLastAccessMs.set(sessionId, Date.now());
      if (options.historyBackend) {
        await createSessionBackend(existing, { historyBackend: options.historyBackend });
      }
      return existing;
    }

    // Captured before the first await, while the caller is still on the stack.
    const openerStack = new Error().stack;
    // Guard against concurrent init for the same session
    const pending = this.pendingSessionDocs.get(sessionId);
    if (pending) {
      const sessionDoc = await pending;
      if (options.historyBackend) {
        await createSessionBackend(sessionDoc, { historyBackend: options.historyBackend });
      }
      return sessionDoc;
    }

    // Serialize activation with renderer-only release for this exact doc. If a
    // local leave already started repo.unloadDoc(), wait for it to finish and
    // open a fresh handle; otherwise the unload could evict the document that
    // the newly activated SessionDocument is about to retain.
    const initPromise = this.withLocalDocOwnership(docId, async () => {
      if (this.cleaningUp) {
        throw new Error('Workspace document manager is closing');
      }
      const sessionDoc = new SessionDocument(
        this.repo,
        sessionId,
        (sessionDocId) => this.unloadDocRoom(sessionDocId),
        this.logger,
        this.sessionBackendFactory(sessionId),
        this.encryptedWorkspace?.repositoryDirectory,
        (localStreamId) => this.enqueueRoostCloudHistory(sessionId, false, localStreamId),
        (syncOptions) => this.syncRoostCloudHistory(sessionId, syncOptions),
        () => this.wakeRoostCloudHistory(sessionId),
        undefined,
        this.workspaceId,
        this.encryptedWorkspace?.verifyEncryptedUserPrimary
      );
      const meta = options.historyBackend ? undefined : await this.repo.getDocMeta(docId);
      const historyBackend =
        options.historyBackend ??
        (!isLoroRepoDocDeleted(meta)
          ? (meta?.meta as Partial<SessionMeta> | undefined)?.historyBackend
          : undefined);
      this.assertHistoryBackend(historyBackend);
      // Observation commands own an isolated manager and must not arm execution's
      // auto-seen/model-summary writers. This option applies to a new open only;
      // it never changes the policies of an already-owned cached document.
      await sessionDoc.init({
        historyBackend,
        skipAutoRead: options.skipAutoRead ?? Boolean(this.sessionHistoryFactory),
      });
      // If cleanup ran while we were initializing, destroy the orphaned doc
      // instead of registering it (cleanUp/cleanSessionDoc only sees this.sessions).
      if (sessionDoc.isDestroyed || this.cleaningUp) {
        if (!sessionDoc.isDestroyed) {
          try {
            await sessionDoc.destroy({ preserveStatus: true });
          } catch (error) {
            if (this.encryptedWorkspace && sessionDoc.getSessionBackend()?.kind === 'roost') {
              this.recordEncryptedRoostHandleError(error);
            }
          }
        }
        throw new Error(
          this.cleaningUp
            ? 'Workspace document manager is closing'
            : `Session doc ${sessionId} was destroyed during init`
        );
      }
      this.sessions.set(sessionId, sessionDoc);
      this.sessionDocLastAccessMs.set(sessionId, Date.now());
      this.logger.debug(
        `[${sessionId}] Session doc cached (${this.sessions.size} cached, opened by ${describeDocOpener(openerStack)})`
      );
      return sessionDoc;
    });

    this.pendingSessionDocs.set(sessionId, initPromise);
    try {
      return await initPromise;
    } catch (error) {
      // Opening imports and syncs the doc; a global-budget rejection here starts
      // an immediate idle eviction pass so the caller's retry can fit.
      reportIfLoroMemoryLimit(error);
      throw error;
    } finally {
      this.pendingSessionDocs.delete(sessionId);
    }
  }

  async getSessionHistorySnapshot(sessionId: SessionId): Promise<SessionHistoryInput[]> {
    if (this.cleaningUp) {
      throw new Error('Workspace document manager is closing');
    }
    const active = this.sessions.get(sessionId);
    if (active && !active.isDestroyed && !this.sessionDocCleanup.has(sessionId)) {
      this.sessionDocLastAccessMs.set(sessionId, Date.now());
      return await (await createSessionBackend(active)).readHistory();
    }

    const pending = this.pendingSessionDocs.get(sessionId);
    if (pending) {
      const pendingDoc = await pending;
      if (this.cleaningUp) {
        throw new Error('Workspace document manager is closing');
      }
      if (!pendingDoc.isDestroyed && !this.sessionDocCleanup.has(sessionId)) {
        return await (await createSessionBackend(pendingDoc)).readHistory();
      }
    }

    const cleanupInFlight = this.sessionDocCleanup.get(sessionId);
    if (cleanupInFlight) {
      await cleanupInFlight.catch(() => undefined);
      if (this.cleaningUp) {
        throw new Error('Workspace document manager is closing');
      }
    }

    const docId = getSessionRoomId(sessionId);
    // A temporary snapshot destroys (and therefore unloads) its SessionDocument.
    // Cancel any renderer-only cloud bridge first, then serialize the complete
    // open/read/destroy lifecycle with raw leave and live SessionDocument takeover.
    this.cancelLocalDocRoomBridge(docId);
    return await this.trackTransientSessionOp(() =>
      this.withLocalDocOwnership(docId, async () => {
        if (this.cleaningUp) {
          throw new Error('Workspace document manager is closing');
        }
        const sessionDoc = new SessionDocument(
          this.repo,
          sessionId,
          (snapshotDocId) => this.unloadDocRoom(snapshotDocId),
          this.logger,
          this.sessionBackendFactory(sessionId),
          this.encryptedWorkspace?.repositoryDirectory,
          undefined,
          undefined,
          undefined,
          undefined,
          this.workspaceId,
          this.encryptedWorkspace?.verifyEncryptedUserPrimary
        );
        const meta = await this.repo.getDocMeta(docId);
        const sessionMeta = !isLoroRepoDocDeleted(meta)
          ? (meta?.meta as Partial<SessionMeta> | undefined)
          : undefined;
        const historyBackend = sessionMeta?.historyBackend;
        this.assertHistoryBackend(historyBackend);
        if (
          historyBackend === 'roost' &&
          this.nativeRoost &&
          !this.usesPrivateSessionProvider(sessionId) &&
          !this.offline &&
          !this.isRemotePlaintextSessionMeta(sessionMeta) &&
          !this.cleaningUp &&
          nativeNamespaceRemote(this.nativeRoost.client, this.workspaceId)
        ) {
          await this.pullNativeRoostHistory(sessionId, {
            signal: this.cleanupAbortController.signal,
          }).catch((error: unknown) => {
            this.logger.debug(
              `[${sessionId}] Cold native Roost history pull skipped for snapshot: ${formatErrorMessage(error)}`
            );
          });
        }
        if (this.cleaningUp) {
          throw new Error('Workspace document manager is closing');
        }
        await sessionDoc.init({
          skipAutoRead: true,
          ...(historyBackend ? { historyBackend } : {}),
        });
        try {
          return await (await createSessionBackend(sessionDoc)).readHistory();
        } finally {
          try {
            await sessionDoc.destroy({ preserveStatus: true });
          } catch (error) {
            if (this.encryptedWorkspace && sessionDoc.getSessionBackend()?.kind === 'roost') {
              this.recordEncryptedRoostHandleError(error);
            }
            throw error;
          }
        }
      })
    );
  }

  /**
   * Observation read of a Session doc without adopting it into the shared
   * `sessions` cache. A cached or initializing doc is read in place. Otherwise
   * a temporary wrapper reads the local replica and is destroyed afterwards.
   * The cloud room is joined outside that wrapper and waited on for at most
   * `remoteSyncTimeoutMs` (0 reads the replica as it is). It is then retained
   * until its first sync completes or {@link TRANSIENT_DOC_ROOM_RETAIN_MS}
   * elapses, so a slow first sync still reaches the replica for the next read
   * while no one-off read keeps the room joined for the life of the process
   * (#2194).
   */
  async readSessionDocTransiently<T>(
    sessionId: SessionId,
    read: (sessionDoc: SessionDocument) => Promise<T>,
    options: { remoteSyncTimeoutMs: number }
  ): Promise<T> {
    if (this.cleaningUp) {
      throw new Error('Workspace document manager is closing');
    }
    if (this.sessions.has(sessionId) || this.pendingSessionDocs.has(sessionId)) {
      return await read(await this.getOrCreateSessionDoc(sessionId));
    }
    const docId = getSessionRoomId(sessionId);
    const temporary = await this.trackTransientSessionOp(() =>
      this.withLocalDocOwnership(docId, async () => {
        if (this.cleaningUp) {
          throw new Error('Workspace document manager is closing');
        }
        // A live owner may have adopted the doc while this read waited.
        if (this.sessions.has(sessionId) || this.pendingSessionDocs.has(sessionId)) return null;
        const sessionDoc = new SessionDocument(
          this.repo,
          sessionId,
          // A local renderer or a retained room still uses the loaded doc.
          async (readDocId) => {
            if (
              this.localRendererDocRooms.has(readDocId) ||
              this.localDocRoomBridges.has(readDocId)
            )
              return;
            await this.unloadDocRoom(readDocId);
          },
          this.logger,
          this.sessionBackendFactory(sessionId),
          this.encryptedWorkspace?.repositoryDirectory,
          undefined,
          undefined,
          undefined,
          options.remoteSyncTimeoutMs,
          this.workspaceId,
          this.encryptedWorkspace?.verifyEncryptedUserPrimary
        );
        const meta = await this.repo.getDocMeta(docId);
        const sessionMeta = !isLoroRepoDocDeleted(meta)
          ? (meta?.meta as Partial<SessionMeta> | undefined)
          : undefined;
        const historyBackend = sessionMeta?.historyBackend;
        this.assertHistoryBackend(historyBackend);
        if (
          historyBackend === 'roost' &&
          this.nativeRoost &&
          !this.usesPrivateSessionProvider(sessionId) &&
          !this.offline &&
          !this.isRemotePlaintextSessionMeta(sessionMeta) &&
          options.remoteSyncTimeoutMs > 0 &&
          !this.cleaningUp &&
          nativeNamespaceRemote(this.nativeRoost.client, this.workspaceId)
        ) {
          await this.pullNativeRoostHistory(sessionId, {
            timeoutMs: options.remoteSyncTimeoutMs,
            signal: this.cleanupAbortController.signal,
          }).catch((error: unknown) => {
            this.logger.debug(
              `[${sessionId}] Transient native Roost pull continues from local replica: ${formatErrorMessage(error)}`
            );
          });
        }
        if (this.cleaningUp) {
          throw new Error('Workspace document manager is closing');
        }
        await sessionDoc.init({
          skipAutoRead: true,
          remoteSync: false,
          ...(historyBackend ? { historyBackend } : {}),
        });
        // A room retained by an earlier read is still in its first sync. Wait on it
        // unless a read already waited its full bound: a status read that never
        // waited must not leave the next history read on an empty replica, while a
        // stuck sync must not add latency to every read.
        const retained = this.localDocRoomBridges.get(docId);
        const room = this.cleaningUp ? null : await this.joinTransientDocRoom(sessionId, docId);
        const syncRoom = retained ? (retained.syncWaitExpired ? null : retained.sub) : room;
        let syncWaitExpired = false;
        let outcome: { ok: true; value: T } | { ok: false; error: unknown };
        try {
          if (syncRoom && options.remoteSyncTimeoutMs > 0 && !this.cleaningUp) {
            const abortSignal = this.cleanupAbortController.signal;
            let onAbort: (() => void) | undefined;
            const cleanupAbortPromise = new Promise<void>((_, reject) => {
              onAbort = () => reject(new Error('Workspace document manager is closing'));
              if (abortSignal.aborted) onAbort();
              else abortSignal.addEventListener('abort', onAbort, { once: true });
            });
            try {
              await withTimeout(
                Promise.race([
                  streamsRoomBinding(syncRoom).firstSyncedWithRemote,
                  cleanupAbortPromise,
                ]),
                options.remoteSyncTimeoutMs,
                `Timeout waiting for transient session doc sync (room=${docId})`
              ).catch((error: unknown) => {
                const pending = this.localDocRoomBridges.get(docId);
                if (pending?.sub === syncRoom) pending.syncWaitExpired = true;
                else if (syncRoom === room) syncWaitExpired = true;
                this.logger.debug(
                  `[${sessionId}] Transient session read continues from the local replica: ${formatErrorMessage(error)}`
                );
              });
            } finally {
              if (onAbort) abortSignal.removeEventListener('abort', onAbort);
            }
          }
          if (this.cleaningUp) {
            throw new Error('Workspace document manager is closing');
          }
          outcome = { ok: true, value: await read(sessionDoc) };
        } catch (error) {
          outcome = { ok: false, error };
        }
        // Registered before the wrapper is destroyed, so its unload is skipped
        // and the in-flight first sync is not aborted.
        if (room && !this.cleaningUp)
          this.retainTransientDocRoom(sessionId, docId, room, { syncWaitExpired });
        else if (room) room.unsubscribe();
        // The read already completed; a failed wrapper cleanup only leaves the
        // doc loaded for its next holder and must not replace that result.
        await sessionDoc.destroy({ preserveStatus: true }).catch((error: unknown) => {
          if (this.encryptedWorkspace && sessionDoc.getSessionBackend()?.kind === 'roost') {
            this.recordEncryptedRoostHandleError(error);
          }
          this.logger.debug(
            `[${sessionId}] Transient session doc cleanup failed: ${formatErrorMessage(error)}`
          );
        });
        return outcome;
      })
    );
    if (!temporary) return await read(await this.getOrCreateSessionDoc(sessionId));
    if (!temporary.ok) throw temporary.error;
    return temporary.value;
  }

  private async joinTransientDocRoom(
    sessionId: SessionId,
    docId: string
  ): Promise<RepoRoomSubscription | null> {
    let room: RepoRoomSubscription;
    try {
      room = await this.repo.joinDocRoom(docId);
    } catch (error) {
      this.logger.debug(
        `[${sessionId}] Transient session read uses the local replica; room join failed: ${formatErrorMessage(error)}`
      );
      return null;
    }
    // Without an attached transport there is nothing to sync or retain.
    if (streamsRoomBinding(room).status === 'detached') {
      room.unsubscribe();
      return null;
    }
    return room;
  }

  /**
   * Keeps a transient read's room until its first sync or a bound. It shares the
   * renderer bridge registry, so a live `getOrCreateSessionDoc`, renderer leave
   * and manager cleanup all cancel it. The doc is unloaded afterwards unless
   * another holder appeared.
   */
  private retainTransientDocRoom(
    sessionId: SessionId,
    docId: string,
    room: RepoRoomSubscription,
    options: { syncWaitExpired: boolean }
  ): void {
    if (this.cleaningUp || this.localDocRoomBridges.has(docId)) {
      room.unsubscribe();
      return;
    }
    let cancel!: () => void;
    const canceled = new Promise<void>((resolve) => {
      cancel = resolve;
    });
    const bridge = { sub: room, cancel, canceled, syncWaitExpired: options.syncWaitExpired };
    this.localDocRoomBridges.set(docId, bridge);
    const generation = this.localDocRoomBridgeGeneration;
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, TRANSIENT_DOC_ROOM_RETAIN_MS);
      timer.unref?.();
    });
    void Promise.race([streamsRoomBinding(room).firstSyncedWithRemote, canceled, bound])
      .catch((error: unknown) => {
        this.logger.debug(
          `[${sessionId}] Transient session room sync failed: ${formatErrorMessage(error)}`
        );
      })
      .finally(() => {
        clearTimeout(timer);
        room.unsubscribe();
        if (this.localDocRoomBridges.get(docId) !== bridge) return;
        this.localDocRoomBridges.delete(docId);
        void this.withLocalDocOwnership(docId, async () => {
          if (
            this.cleaningUp ||
            generation !== this.localDocRoomBridgeGeneration ||
            this.sessions.has(sessionId) ||
            this.pendingSessionDocs.has(sessionId) ||
            this.localDocRoomBridges.has(docId) ||
            this.localRendererDocRooms.has(docId)
          ) {
            return;
          }
          await this.unloadDocRoom(docId);
        }).catch((error: unknown) => {
          this.logger.debug(
            `[${sessionId}] Failed to release transient session doc: ${formatErrorMessage(error)}`
          );
        });
      });
  }

  async createClientPluginSession(
    p: Omit<
      Extract<
        import('@lody/shared/plugins/machine-rpc').PluginMachineRequest,
        { method: 'plugin/session-create' }
      >['params'],
      'clientDigest'
    >,
    userId: string,
    machineId: MachineId,
    admitWrite: () => void
  ) {
    const { planSessionPullRequestLink, canReadAgentRole, snapshotAgentRole } =
      await import('@lody/shared');
    const pr =
      p.input.pullRequestUrl === undefined
        ? undefined
        : planSessionPullRequestLink(undefined, p.input.pullRequestUrl, 'user', Date.now());
    if (pr && !pr.ok) throw Error('Unsupported pull request link');
    const parent = p.input.parentSession
      ? ((
          await this.repo.getDocMeta(getSessionRoomId(p.input.parentSession.sessionId as SessionId))
        )?.meta as SessionMeta | undefined)
      : undefined;
    let role: import('@lody/shared').AgentRole | undefined;
    if (p.input.roleId) {
      const { loadWorkspaceAgentRoleCatalog, selectAgentRoleTarget } =
        await import('../agent-role-create');
      const row = (await loadWorkspaceAgentRoleCatalog(this, this.workspaceId)).get(p.input.roleId);
      if (!row || !canReadAgentRole(row, userId)) throw Error('Plugin role unavailable');
      role = selectAgentRoleTarget([row], row.id, { machineId });
    }
    const selected = (p.input.skillIds ?? []).filter((id) => id.startsWith('plugin:'));
    const contributions =
      selected.length || role?.id.startsWith('plugin:') ? await this.pluginWorkflows() : [];
    const workflowRole =
      role && contributions.find((g) => g.roles.has(role.id))?.roles.get(role.id);
    const skillPrompt = selected
      .filter((id) => !workflowRole?.skills.includes(id))
      .map((id) => {
        const s = contributions.find((g) => g.skills.has(id))?.skills.get(id);
        if (!s) throw Error('Plugin skill unavailable');
        return s.markdown;
      })
      .join('\n\n');
    const providerId = role?.agentConfigId ?? p.input.providerId;
    const configs = [
      ...(await listMergedAgentConfigs(this.repo, this.workspaceId, [machineId])),
      ...(await this.workflowProviders(machineId)),
    ];
    const config = configs.find(
      (c) => c.machineId === machineId && (!providerId || c.id === providerId)
    );
    if (!config) throw Error('No matching agent configuration');
    admitWrite();
    const id = await this.createReservedPluginSession(
      {
        callerUserId: userId,
        pluginId: p.pluginId,
        canonicalTargetKey: JSON.stringify([machineId, p.target.projectId ?? null]),
      },
      p.input.requestId,
      p.input.businessKey ?? null,
      p.input,
      {
        machineId,
        ...(pr?.ok ? { [pr.field]: pr.value } : {}),
        ...(role
          ? {
              agentRoleId: role.id,
              agentRoleRevision: role.revision,
            }
          : {}),
        ...(parent
          ? {
              openedBySessionId: parent.id,
              ...(parent.parentSessionId ? { openedByRootSessionId: parent.parentSessionId } : {}),
            }
          : {}),
        ...(p.input.originTurn
          ? {
              pluginOriginTurn: {
                sessionId: p.input.originTurn.session.sessionId,
                userTurnId: p.input.originTurn.userTurnId,
              },
            }
          : {}),
        createdAt: new Date().toISOString(),
        agentConfigId: config.id,
        cliType: config.cliType,
        agentType: config.agentType,
        historyBackend: this.encryptedWorkspace ? 'loro' : NEW_SESSION_HISTORY_BACKEND,
        ...(p.target.projectId
          ? {
              project: {
                kind: 'local',
                localProjectId: p.target.projectId as import('@lody/shared').LocalProjectId,
              },
            }
          : {}),
      },
      admitWrite,
      role
        ? {
            snapshot: snapshotAgentRole(role),
            prefix: role.promptPrefix,
            ...role.runConfig,
            mcpServerIds: workflowRole?.mcpServers,
          }
        : undefined,
      skillPrompt
    );
    admitWrite();
    const record = await this.repo.getDocMeta(getSessionRoomId(id));
    const meta = record?.meta as SessionMeta | undefined;
    if (!meta || meta.userId !== userId || meta.machineId !== machineId)
      throw Error('Session receipt mismatch');
    const { pluginInitialRole } = await import('@lody/shared/plugins/machine-rpc');
    const receipts = new SessionCreateReceipts(this.pluginReceiptsPath);
    let frozenRole, frozenSkills;
    try {
      frozenSkills = receipts.skillPrompt(id);
      frozenRole = pluginInitialRole.optional().parse(receipts.initialRole(id));
    } finally {
      receipts.close();
    }
    return {
      type: 'plugin/session-create' as const,
      sessionId: id,
      userId,
      createdAt: meta.createdAt,
      cliType: meta.cliType,
      agentType: meta.agentType,
      role: frozenRole,
      skillPrompt: frozenSkills,
      archived: !!record?.deleted || !!meta.isArchived,
    };
  }

  get pluginResultRepository(): string {
    return (
      this.encryptedWorkspace?.repositoryDirectory ?? getLoroRepoStorageBaseDir(this.workspaceId)
    );
  }

  private get pluginReceiptsPath(): string {
    return join(
      this.encryptedWorkspace?.repositoryDirectory ?? getLoroRepoStorageBaseDir(this.workspaceId),
      'plugin-session-receipts.sqlite'
    );
  }

  releaseArchivedPluginSession(sessionId: SessionId): void {
    if (!existsSync(this.pluginReceiptsPath)) return;
    const receipts = new SessionCreateReceipts(this.pluginReceiptsPath);
    try {
      receipts.releaseArchived(this.workspaceId, sessionId);
    } finally {
      receipts.close();
    }
  }

  private readonly pendingReservedSessions = new Map<SessionId, Promise<SessionId>>();

  async createReservedPluginSession(
    scope: Omit<CreateScope, 'workspaceId'>,
    requestId: string,
    businessKey: string | null,
    normalizedPayload: Parameters<SessionCreateReceipts['reserve']>[3],
    meta: Omit<SessionMeta, 'id' | 'userId'>,
    admitWrite: () => void,
    initialRole?: object,
    skillPrompt?: string
  ): Promise<SessionId> {
    admitWrite();
    const receipts = new SessionCreateReceipts(this.pluginReceiptsPath);
    let id: SessionId;
    try {
      const reserve = () =>
        receipts.reserve(
          { ...scope, workspaceId: this.workspaceId },
          requestId,
          businessKey,
          normalizedPayload,
          initialRole,
          skillPrompt
        ) as SessionId;
      try {
        id = reserve();
      } catch (error) {
        if (!(error instanceof ActivePluginBusinessKey)) throw error;
        // Archive can arrive while the machine is offline; the watcher is not durable.
        const archived = await this.repo.getDocMeta(getSessionRoomId(error.sessionId as SessionId));
        if ((archived?.meta as SessionMeta | undefined)?.isArchived !== true) throw error;
        admitWrite();
        receipts.releaseArchived(this.workspaceId, error.sessionId);
        id = reserve();
      }
    } finally {
      receipts.close();
    }
    const pending = this.pendingReservedSessions.get(id);
    if (pending) return pending;
    const room = getSessionRoomId(id);
    const create = this.repo.getDocMeta(room).then(async (existing) => {
      admitWrite();
      const provenance = {
        createdByPluginId: scope.pluginId,
        ...(businessKey !== null ? { businessKey } : {}),
      };
      if (!existing) {
        await this.repo.upsertDocMeta(room, {
          ...meta,
          id,
          userId: scope.callerUserId,
          ...provenance,
        });
      } else if (!existing.deleted) {
        // Replay can encounter metadata created before receipts were projected to the catalog.
        const saved = existing.meta as SessionMeta;
        if (
          !saved.createdByPluginId &&
          saved.userId === scope.callerUserId &&
          saved.machineId === meta.machineId
        )
          await this.repo.upsertDocMeta(room, provenance);
      }
      return id;
    });
    this.pendingReservedSessions.set(id, create);
    try {
      return await create;
    } finally {
      this.pendingReservedSessions.delete(id);
    }
  }

  async createSession(
    machineId: string,
    cliType: AgentConfigCliType,
    agentType: AgentType,
    title?: string
  ): Promise<SessionId> {
    const sessionId = uuidv4() as SessionId;

    const createdAt = new Date().toISOString();
    const sessionMeta: SessionMeta = {
      id: sessionId,
      machineId: machineId as MachineId,
      createdAt,
      userId: this.userId,
      status: SessionStatusFactory.initializing(),
      isArchived: false,
      cliType,
      agentType,
      historyBackend: this.encryptedWorkspace ? 'loro' : NEW_SESSION_HISTORY_BACKEND,
    };
    const sanitizedTitle = title?.trim();
    if (sanitizedTitle) {
      sessionMeta.title = sanitizedTitle;
    }

    await this.repo.upsertDocMeta(getSessionRoomId(sessionId), sessionMeta);
    return sessionId;
  }

  /** Low-level session presence publish. Call only from the session-active-presence lease owner. */
  publishSessionPresence(
    sessionId: SessionId,
    machineId: MachineId,
    status: SessionStatus,
    lastOutputAt?: number
  ): void {
    this.presenceRuntime?.setSessionPresence({
      sessionId,
      machineId,
      status,
      ...(lastOutputAt !== undefined ? { lastOutputAt } : {}),
    });
  }

  /** Clear this instance's session presence entry (e.g. after dispatch recovery fails). */
  clearSessionPresence(sessionId: SessionId): void {
    this.presenceRuntime?.clearSessionPresence(sessionId);
  }

  async hasAgentConfig(
    cliType: AgentConfigCliType,
    agentType: string,
    machineId: MachineId
  ): Promise<boolean> {
    const configs = await listMergedAgentConfigs(this.repo, this.workspaceId, [machineId]);
    for (const meta of configs) {
      if (
        meta.cliType === cliType &&
        meta.agentType === agentType &&
        meta.machineId === machineId
      ) {
        return true;
      }
    }
    return false;
  }

  async findSoleAgentConfig(
    cliType: AgentConfigCliType,
    agentType: string,
    machineId: MachineId
  ): Promise<AgentConfigMeta | undefined> {
    return await findSoleMachineAgentConfig(
      this.repo,
      this.workspaceId,
      machineId,
      cliType,
      agentType
    );
  }

  /** Auto-registered builtin provider types the user removed on this machine, so they must not be auto-registered at startup. */
  async getBuiltinAgentOptOuts(machineId: MachineId): Promise<Set<AutoRegisteredBuiltinAgentType>> {
    return await readMachineBuiltinAgentOptOuts(this.repo, this.workspaceId, machineId);
  }

  async getAgentConfigById(
    agentConfigId: AgentConfigId,
    machineId?: MachineId
  ): Promise<AgentConfigMeta | null> {
    if (
      agentConfigId.startsWith('plugin:') &&
      this.workflowMachineId &&
      (!machineId || machineId === this.workflowMachineId)
    )
      return (
        (await this.workflowProviders(this.workflowMachineId)).find(
          (c) => c.id === agentConfigId
        ) ?? null
      );
    if (machineId) {
      return (
        await readMergedAgentConfigById(this.repo, this.workspaceId, machineId, agentConfigId)
      ).config;
    }
    const configs = await listMergedAgentConfigs(this.repo, this.workspaceId);
    return configs.find((config) => config.id === agentConfigId) ?? null;
  }

  /**
   * Resolve the daemon-authoritative Provider config used by a process-launching
   * Machine RPC. Published configs and durable provider-setup rows are the only
   * accepted sources; caller-supplied launch fields never participate.
   */
  async getAgentConfigForMachineLaunch(
    agentConfigId: AgentConfigId,
    machineId: MachineId
  ): Promise<AgentConfigMeta | null> {
    const config = await this.getAgentConfigById(agentConfigId, machineId);
    if (config) {
      return isValidDaemonLaunchConfig(config, agentConfigId, machineId) ? config : null;
    }

    const handle = await openMachineAgentRows(this.repo, this.workspaceId, machineId);
    const rows = readMachineFlockRowsFromFlock(handle.flock, {
      prefixes: [
        machineFlockKeys.providerSetup(agentConfigId),
        machineFlockKeys.providerSetupCancellation(agentConfigId),
      ],
    });
    if (getMachineFlockProviderSetupCancellations(rows)[agentConfigId]) {
      return null;
    }
    const setup = getMachineFlockProviderSetups(rows)[agentConfigId];
    return setup?.machineId === machineId &&
      isValidDaemonLaunchConfig(setup.config, agentConfigId, machineId)
      ? setup.config
      : null;
  }

  async createAgentConfig(
    cliType: AgentConfigCliType,
    agentType: AgentType,
    machineId: MachineId,
    name?: string
  ): Promise<AgentConfigId> {
    const agentConfigId = uuidv4() as AgentConfigId;
    await upsertMachineAgentConfig(
      this.repo,
      this.workspaceId,
      {
        id: agentConfigId,
        machineId,
        name: name ?? agentType,
        description: undefined,
        cliType,
        agentType,
        env: {},
      } satisfies AgentConfigMeta,
      { sync: this, reason: 'agent-config-upsert' }
    );
    return agentConfigId;
  }

  private machineAgentPublishBreaker: MachineAgentPublishBreaker | null = null;

  /** Daemon only: this process alone owns the machine's Agents and publishes them. */
  attachMachineAgentStore(store: MachineAgentStore): void {
    this.machineAgentPublishBreaker?.cleanUp();
    this.machineAgentPublishBreaker = new MachineAgentPublishBreaker({
      workspaceId: this.workspaceId,
      machineId: store.machineId,
      logger: this.logger,
      onScheduledCheck: () => {
        void this.publishMachineAgents({ fromTimer: true });
      },
    });
    bindMachineAgentStore(this.repo, store);
    store.onChange(() => {
      void this.publishMachineAgents();
    });
  }

  getMachineAgentStore(): MachineAgentStore | undefined {
    return getBoundMachineAgentStore(this.repo);
  }

  /** Runs after every store change and whenever someone else changed the published rows. */
  async publishMachineAgents(
    options: { readonly fromTimer?: boolean; readonly localMutation?: boolean } = {}
  ): Promise<void> {
    const store = this.getMachineAgentStore();
    if (!store || this.cleaningUp) return;
    try {
      const handle = await this.repo.openFlockDoc(
        getMachineFlockDocId(this.workspaceId, store.machineId)
      );
      if (this.cleaningUp) return;
      const breaker = this.machineAgentPublishBreaker;
      // Plan + breaker decision + write run synchronously with no `await` in between.
      const changed = breaker
        ? breaker.runPlan(store, handle.flock, store.planPublish(handle.flock), options)
        : store.publish(handle.flock);
      if (!changed) return;
      await this.repo.flush();
      this.markMachineFlockDocDirty(store.machineId, { reason: 'machine-agents-publish' });
    } catch (error) {
      if (options.fromTimer) {
        this.machineAgentPublishBreaker?.rearmHalfOpenProbeOnError();
      }
      this.logger.warn(
        `[${this.workspaceId}] Could not publish this machine's Agents: ${formatErrorMessage(error)}`
      );
    }
  }

  /**
   * One import of Agents saved before this machine owned them; needs a synchronized document.
   * Returns those whose model list did not come along and has to be read again.
   */
  async migrateMachineAgents(localAgentTypes: readonly string[]): Promise<AgentConfigId[]> {
    const store = this.getMachineAgentStore();
    if (!store) return [];
    if (store.migrated) {
      await this.removeImportedAgentRecords();
      return [];
    }
    const handle = await this.repo.openFlockDoc(
      getMachineFlockDocId(this.workspaceId, store.machineId)
    );
    const legacyConfigs = await this.listImportedAgentRecords(store.machineId);
    store.completeMigration(handle.flock, { localAgentTypes, legacyConfigs });
    await this.publishMachineAgents({ localMutation: true });
    await this.removeImportedAgentRecords();
    if (store.importsSharedAgents) return [];
    return Object.values(
      await readMachineAgentConfigs(this.repo, this.workspaceId, store.machineId)
    ).map((config) => config.id);
  }

  private async listImportedAgentRecords(machineId: MachineId): Promise<AgentConfigMeta[]> {
    return (await listLoroRepoMetaAgentConfigs(this.repo)).filter(
      (config) => config.machineId === machineId
    );
  }

  /**
   * Removes old workspace metadata that held the same keys, once the store has them. Every
   * start repeats it, because an earlier one can stop between the import and the removal.
   */
  async removeImportedAgentRecords(): Promise<void> {
    const store = this.getMachineAgentStore();
    if (!store?.migrated) return;
    try {
      for (const config of await this.listImportedAgentRecords(store.machineId))
        await deleteLoroRepoMetaAgentConfigIfPresent(this.repo, config.id);
    } catch (error) {
      this.logger.warn(
        `[${this.workspaceId}] Could not remove imported Agent records: ${formatErrorMessage(error)}`
      );
    }
  }

  async registerMachine(machineId: MachineId, machine: MachineMetaPatch): Promise<void> {
    if (!this.machine) {
      this.machine = this.createMachineDocument(machineId);
      await this.machine.init();
    }
    // Machine online/offline state lives on the ephemeral presence channel
    // only; durable `lastSeen` is legacy and no longer written.
    await this.machine.setMetaState(machine);
    this.presenceRuntime?.setMachineOnline(machineId);
  }

  /**
   * Three-state machine liveness from the ephemeral presence replica.
   *
   * A fresh heartbeat proves online whenever it was received, so `online` is
   * read even while the room is not joined: the SDK leaves `joined` for every
   * live-read recycle and for any failed local POST, although remote heartbeats
   * already received remain valid evidence until they expire. Only a joined
   * room proves ABSENCE, so `synced` gates the offline verdict.
   */
  async getMachinePresenceView(options: { timeoutMs?: number } = {}): Promise<MachinePresenceView> {
    if (!this.presenceRuntime) return { online: new Set(), synced: false };
    const synced = await this.presenceRuntime.waitUntilJoined(options.timeoutMs ?? 10_000);
    return {
      online: collectOnlineMachineIdsFromPresence(
        this.presenceRuntime.getPresenceStates(),
        getServerNow()
      ),
      synced,
    };
  }

  /**
   * Current parsed presence snapshot, or null when the presence room is
   * unavailable. Read-only access for the PR poller's viewed-session signal.
   */
  getPresenceStates(): LodyPresenceStateMap | null {
    return this.presenceRuntime?.getPresenceStates() ?? null;
  }

  /**
   * Subscribe to parsed presence snapshots (fires on any store change).
   * Returns the unsubscribe fn, or null when the presence room is unavailable.
   */
  subscribePresenceStates(listener: (states: LodyPresenceStateMap) => void): (() => void) | null {
    return this.presenceRuntime?.subscribe(listener) ?? null;
  }

  async updateRateLimits(
    machineId: MachineId,
    agentConfigId: AgentConfigId | undefined,
    cliType: string,
    limits: RateLimit | readonly RateLimit[],
    shouldWrite: () => boolean = () => true,
    expectedConfig?: AgentConfigMeta,
    options?: { readonly awaitSync?: { readonly reason: string; readonly timeoutMs: number } }
  ): Promise<void> {
    if (!this.machine) {
      this.machine = this.createMachineDocument(machineId);
      await this.machine.init();
    }
    const awaitSync = options?.awaitSync;
    const changed = await this.machine.updateRateLimits(
      agentConfigId,
      cliType,
      limits,
      shouldWrite,
      expectedConfig,
      awaitSync ? { sync: 'none' } : undefined
    );
    if (!changed || !awaitSync || !shouldWrite()) return;
    await this.machineFlockSync.markDirtyAndWait(machineId, awaitSync);
  }

  async clearRateLimits(
    machineId: MachineId,
    agentConfigId: AgentConfigId,
    options?: { readonly awaitSync?: { readonly reason: string; readonly timeoutMs: number } }
  ): Promise<void> {
    if (!this.machine) {
      this.machine = this.createMachineDocument(machineId);
      await this.machine.init();
    }
    const awaitSync = options?.awaitSync;
    const changed = await this.machine.clearRateLimits(
      agentConfigId,
      awaitSync ? { sync: 'none' } : undefined
    );
    if (!changed || !awaitSync) return;
    await this.machineFlockSync.markDirtyAndWait(machineId, awaitSync);
  }

  async updateAcpCapabilities(
    machineId: MachineId,
    configId: AgentConfigId,
    cliType: AgentConfigCliType,
    agentType: string,
    modes: AcpModeSummary[],
    models: AcpModelSummary[],
    configOptions: AcpConfigOptionSummary[] | undefined,
    availableCommands: AcpCommandSummary[] | undefined,
    sessionFork: boolean,
    sourceVersion: string,
    modelReasoningEfforts?: Record<string, string[]>,
    acknowledgedSteer = false,
    goalActions?: SessionGoalAction[],
    options: AcpCapabilityWriteOptions = {}
  ): Promise<AcpCapabilityCacheEntry> {
    options.signal?.throwIfAborted();
    if (!this.machine) {
      this.machine = this.createMachineDocument(machineId);
      await this.machine.init();
    }
    options.signal?.throwIfAborted();
    return await this.machine.updateAcpCapabilities(
      configId,
      cliType,
      agentType,
      modes,
      models,
      configOptions,
      availableCommands,
      sessionFork,
      sourceVersion,
      modelReasoningEfforts,
      acknowledgedSteer,
      goalActions,
      options
    );
  }

  async updateAcpAuthMethods(
    machineId: MachineId,
    configId: AgentConfigId,
    authMethods: NonNullable<AcpCapabilityCacheEntry['authMethods']>
  ): Promise<void> {
    if (!this.machine) {
      this.machine = this.createMachineDocument(machineId);
      await this.machine.init();
    }
    await this.machine.updateAcpAuthMethods(configId, authMethods);
  }

  async recordObservedAcpModelConfigOptions(
    machineId: MachineId,
    configId: AgentConfigId,
    sourceVersion: string,
    configOptions: AcpConfigOptionSummary[]
  ): Promise<boolean> {
    if (!this.machine) {
      this.machine = this.createMachineDocument(machineId);
      await this.machine.init();
    }
    return await this.machine.recordObservedAcpModelConfigOptions(
      configId,
      sourceVersion,
      configOptions
    );
  }

  async getAcpCapabilities(
    machineId: MachineId,
    configId: AgentConfigId
  ): Promise<AcpCapabilityCacheEntry | undefined> {
    if (!this.machine) {
      this.machine = this.createMachineDocument(machineId);
      await this.machine.init();
    }
    return this.machine.getAcpCapabilities(configId);
  }

  /** Publishes one read of a machine's Sorbet store to its Flock; see `writeSorbetStoreMirror`. */
  async writeSorbetStoreMirror(machineId: MachineId, mirror: SorbetStoreMirror): Promise<boolean> {
    return await (await this.machineDocument(machineId)).writeSorbetStoreMirror(mirror);
  }

  /** Publishes this machine owner's MCP readiness observation to its own Machine Flock. */
  async writeMcpReadiness(
    machineId: MachineId,
    mcpServerId: McpServerId,
    readiness: McpMachineReadiness
  ): Promise<boolean> {
    return await (await this.machineDocument(machineId)).writeMcpReadiness(mcpServerId, readiness);
  }

  private async machineDocument(machineId: MachineId): Promise<MachineDocument> {
    if (!this.machine) {
      this.machine = this.createMachineDocument(machineId);
      await this.machine.init();
    }
    return this.machine;
  }

  private createMachineDocument(machineId: MachineId): MachineDocument {
    return new MachineDocument(this.repo, this.workspaceId, machineId, (reason) => {
      this.markMachineFlockDocDirty(machineId, { reason });
    });
  }

  /**
   * Restores this machine document when the repo marks it as missing/deleted.
   * This should be called on reconnect to prevent stale offline status.
   */
  async restoreMachineDocument(machineId: MachineId): Promise<void> {
    const machineRoomId = getMachineRoomId(machineId);
    await this.repo.restoreDoc(machineRoomId);
    this.logger.debug(`Restored machine document for ${machineId}`);
  }

  /**
   * Watches for machine document existence changes and restores the document if needed.
   * This ensures the machine stays online even if the repo marks it missing unexpectedly.
   */
  watchMachineDocumentExistence(machineId: MachineId): void {
    // Clean up any existing watcher
    this.machineExistenceWatcher?.unsubscribe();

    const machineRoomId = getMachineRoomId(machineId);
    this.machineExistenceWatcher = this.repo.watch(
      (event) => {
        if (
          event.kind === 'doc-existence-changed' &&
          event.docId === machineRoomId &&
          (event.to === 'deleted' || event.to === 'missing')
        ) {
          this.logger.debug(`Detected missing machine document for ${machineId}, restoring it`);
          void this.restoreMachineDocument(machineId);
        }
      },
      { kinds: ['doc-existence-changed'], docIds: [machineRoomId] }
    );
    this.logger.debug(`Started watching document existence for machine ${machineId}`);
  }

  canDrainDeferredEncryptedCleanup(cause: unknown): boolean {
    return (
      this.encryptedRemovalDrainDepth > 0 &&
      !this.unresolvedEncryptedRoostHandleError &&
      Boolean(
        this.deferredEncryptedRoostDrain &&
        isOnlyDeferredCleanupError(cause, this.deferredEncryptedRoostCleanupErrors)
      )
    );
  }

  async waitForDeferredEncryptedCleanup(cause: unknown): Promise<void> {
    if (!this.canDrainDeferredEncryptedCleanup(cause)) throw cause;
    const deferred = this.deferredEncryptedRoostDrain!;
    if (!(await deferred)) throw cause;
  }

  /** A recorded access loss owns erasure after the closing workspace releases its handles. */
  async drainForEncryptedRemoval(stop: () => Promise<void>): Promise<void> {
    this.encryptedRemovalDrainDepth += 1;
    try {
      await stop();
    } catch (cause) {
      await this.waitForDeferredEncryptedCleanup(cause);
    } finally {
      this.encryptedRemovalDrainDepth -= 1;
    }
  }

  private async cleanupEncryptedCommandRoostRemoteReadFiles(): Promise<void> {
    const dbPath = this.encryptedCommandRoostRemoteReadDbPath;
    if (!dbPath) return;
    this.encryptedCommandRoostRemoteReadDbPath = undefined;
    const files = [
      dbPath,
      `${dbPath}-wal`,
      `${dbPath}-shm`,
      `${dbPath}.identity.sqlite3`,
      `${dbPath}.identity.sqlite3-wal`,
      `${dbPath}.identity.sqlite3-shm`,
    ];
    await Promise.allSettled(files.map((file) => rm(file, { force: true })));
  }

  private async closeEncryptedWorkspace(): Promise<void> {
    if (!this.encryptedWorkspace) return;
    if (this.encryptedCommandRoostRemoteReadDbPath) {
      await this.cleanupEncryptedCommandRoostRemoteReadFiles();
    }
    const close = this.encryptedWorkspace.close();
    this.encryptedWorkspaceClosed ??= close.then(
      () => true,
      () => false
    );
    await close;
  }

  async cleanUp(options: { fast?: boolean; preserveSessionStatus?: boolean } = {}) {
    this.cleaningUp = true;
    this.cleanupAbortController.abort();
    const failures: Error[] = [];
    let nonDeferrableFailureCount = 0;
    const recordFailure = (
      scope: string,
      cause: unknown,
      persistenceUnconfirmed = false,
      deferrable = false
    ) => {
      if (!deferrable) nonDeferrableFailureCount += 1;
      const reasons = cleanupFailureReasons(cause);
      const detail = reasons.length ? reasons.join(', ') : 'underlying reason unavailable';
      failures.push(
        new Error(
          `${scope}: ${detail}${persistenceUnconfirmed ? '; persistence unconfirmed' : ''}`,
          { cause }
        )
      );
    };
    const stopRoostHistory = this.closeRoostCloudHistory().catch((error) => {
      recordFailure('Roost cloud history', error);
      return undefined;
    });
    try {
      await this.catalogSync?.close();
    } catch (error) {
      recordFailure('Catalog subscriptions', error);
    }
    this.localDocRoomBridgeGeneration += 1;
    for (const docId of [...this.localDocRoomBridges.keys()]) {
      this.cancelLocalDocRoomBridge(docId);
    }
    try {
      await this.localLoroDataPlaneServer?.disposeLegacy();
    } catch (error) {
      // Still stop presence: a live owner left behind would refuse every later
      // owner of this workspace, while a stopped one can be retired.
      await this.presenceRuntime?.stop().catch(() => undefined);
      throw error;
    }
    try {
      await Promise.all([this.machineMonitorRuntime?.stop(), this.promptSuggestions?.stop()]);
    } catch (error) {
      this.logger.debug(
        `[${this.workspaceId}] Failed to stop advisory workspace runtimes: ${formatErrorMessage(error)}`
      );
    }
    const closeDrain = await stopRoostHistory;
    if (this.localDataPlaneMetaCloudSyncInFlight) {
      await withTimeout(
        this.localDataPlaneMetaCloudSyncInFlight.catch(() => undefined),
        options.fast ? 1_000 : SYNC_CONFIRMATION_TIMEOUT_MS,
        `Timeout waiting for local data-plane metadata sync cleanup (workspace=${this.workspaceId})`
      ).catch(() => undefined);
    }
    const encryptedRoostDrain = this.encryptedWorkspace
      ? (closeDrain ?? this.roostCloudHistoryDraining)
      : undefined;
    if (this.remoteStreamsTokens) {
      try {
        await this.detachRemoteStreamsTransport();
      } catch (error) {
        recordFailure('Remote sync transport', error);
      }
    }
    try {
      await this.presenceRuntime?.stop();
    } catch (error) {
      recordFailure('Presence release', error);
      this.logger.debug(
        `[${this.workspaceId}] Failed to stop Loro presence runtime: ${formatErrorMessage(error)}`
      );
    }
    this.detachMachineFlockMetaRoomSyncedListener?.();
    this.detachMachineFlockMetaRoomSyncedListener = null;
    this.machineAgentPublishBreaker?.cleanUp();
    this.machineAgentPublishBreaker = null;
    await this.sqliteRepoMaintenance?.close();
    await this.machineFlockSync.cleanUp();
    await this.connectionRecovery.cleanUp();
    const attempt = async (
      scope: string,
      close: () => Promise<unknown>,
      onError?: (cause: unknown) => boolean | void
    ) => {
      try {
        await close();
      } catch (cause) {
        const deferrable = onError?.(cause) === true;
        recordFailure(scope, cause, true, deferrable);
      }
    };
    // An init rejection has no registered doc. A destroy rejection must be reported.
    await Promise.allSettled(this.pendingSessionDocs.values());
    this.pendingSessionDocs.clear();
    const unsettledTransientOps: Promise<unknown>[] = [];
    let encryptedTransientUnsettled = false;
    const transientOps = [...this.activeTransientSessionOps];
    if (transientOps.length > 0) {
      const transientAll = Promise.allSettled(transientOps);
      const baseBudgetMs = Math.max(0, this.roostCloudHistoryDrainBudgetMs);
      const budgetMs = this.encryptedWorkspace
        ? baseBudgetMs
        : options.fast
          ? Math.min(1_000, baseBudgetMs)
          : baseBudgetMs;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        transientAll.then(() => {
          settled = true;
        }),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, budgetMs);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (!settled) {
        if (this.encryptedWorkspace) {
          this.roostCloudHistoryDrainBudgetMs = 0;
          encryptedTransientUnsettled = true;
          unsettledTransientOps.push(transientAll);
          recordFailure(
            'Transient session reads',
            new Error('Transient session reads did not finish before encrypted workspace close'),
            true,
            true
          );
        } else {
          this.logger.warn(
            `Transient session reads did not finish within ${budgetMs}ms during cleanup; continuing teardown`
          );
        }
      }
    }
    this.localDocRoomBridges.clear();
    for (const bridge of this.localFlockRoomBridges.values()) {
      bridge.sub?.unsubscribe();
    }
    this.localFlockRoomBridges.clear();

    let encryptedRoostHandleUnconfirmed = encryptedTransientUnsettled;
    for (const sessionId of [...this.sessions.keys()]) {
      const sessionDoc = this.sessions.get(sessionId);
      await attempt(
        `Session ${sessionId}`,
        () => this.cleanSessionDoc(sessionId, { preserveStatus: options.preserveSessionStatus }),
        (cause) => {
          if (
            this.encryptedWorkspace &&
            sessionDoc?.getSessionBackend?.()?.kind === 'roost' &&
            isRoostHandleReleaseUnconfirmed(cause)
          ) {
            this.recordEncryptedRoostHandleError(cause);
            encryptedRoostHandleUnconfirmed = true;
            return Boolean(pendingRoostHandleRelease(cause));
          }
          return false;
        }
      );
    }
    await attempt('Machine document', async () => this.machine?.destroy());
    this.machine = null;
    this.sessions.clear();
    this.sessionDocLastAccessMs.clear();
    this.machineExistenceWatcher?.unsubscribe();
    this.machineExistenceWatcher = null;
    this.remoteStreamsStatusUnsubscribe?.();
    this.remoteStreamsStatusUnsubscribe = null;
    await this.destroyRepo({ fast: options.fast });
    const finalEncryptedDrain = encryptedRoostDrain ?? this.roostCloudHistoryDraining;
    let encryptedRoostDrainUnsettled = false;
    if (this.encryptedWorkspace && finalEncryptedDrain) {
      const drainResult = await this.awaitBoundedRoostDrain(finalEncryptedDrain);
      if (!drainResult.settled) {
        this.roostCloudHistoryDrainBudgetMs = 0;
        encryptedRoostHandleUnconfirmed = true;
        encryptedRoostDrainUnsettled = true;
        recordFailure(
          'Roost cloud history drain',
          new Error('Encrypted Roost cloud history sync did not finish draining before close'),
          true,
          true
        );
      } else {
        for (const error of drainResult.errors) {
          this.recordEncryptedRoostHandleError(error);
        }
        const activeHandleError = this.getUnresolvedEncryptedRoostHandleError();
        if (activeHandleError) {
          this.roostCloudHistoryDrainBudgetMs = 0;
          encryptedRoostHandleUnconfirmed = true;
          recordFailure(
            'Roost cloud history drain',
            activeHandleError,
            true,
            !this.unresolvedEncryptedRoostHandleError
          );
        }
      }
    }
    const unresolvedHandleError = this.getUnresolvedEncryptedRoostHandleError();
    if (this.encryptedWorkspace && unresolvedHandleError) {
      if (!encryptedRoostHandleUnconfirmed) {
        recordFailure(
          'Roost cloud history drain',
          unresolvedHandleError,
          true,
          !this.unresolvedEncryptedRoostHandleError
        );
      }
      encryptedRoostHandleUnconfirmed = true;
    }
    let cleanupFailure: AggregateError | undefined;
    if (failures.length) {
      const details = failures.slice(0, 16).map((error) => error.message);
      if (failures.length > details.length)
        details.push(`${failures.length - details.length} more failures`);
      cleanupFailure = new AggregateError(
        failures,
        `Workspace cleanup failed: ${details.join('; ')}`
      );
      this.logger.warn(
        `[${this.workspaceId}] ${failures.map((error) => formatErrorMessage(error)).join('; ')}`
      );
    }
    await this.closeNativeRoost();
    if (this.nativeCloudWorkspaceAttach) {
      await this.nativeCloudWorkspaceAttach.catch(() => {});
    }
    this.nativeCloudWorkspace?.workspace.close();
    await this.nativeCloudWorkspace?.closeTokens();
    this.nativeCloudWorkspace = null;
    this.nativeRepoClient = null;
    if (this.encryptedWorkspace && encryptedRoostHandleUnconfirmed) {
      await this.encryptedWorkspace.stopRpc?.().catch(() => undefined);
      const hasPendingReleases = this.pendingEncryptedRoostReleases.size > 0;
      const hasActiveTransientOps = this.activeTransientSessionOps.size > 0;
      if (
        !encryptedRoostDrainUnsettled &&
        !encryptedTransientUnsettled &&
        !this.unresolvedEncryptedRoostHandleError &&
        !hasPendingReleases &&
        !hasActiveTransientOps
      ) {
        await this.closeEncryptedWorkspace();
      } else if (
        (encryptedRoostDrainUnsettled || encryptedTransientUnsettled || hasPendingReleases) &&
        (!encryptedRoostDrainUnsettled || finalEncryptedDrain) &&
        !this.unresolvedEncryptedRoostHandleError &&
        !this.encryptedWorkspaceClosed
      ) {
        const drainPromise =
          encryptedRoostDrainUnsettled && finalEncryptedDrain
            ? finalEncryptedDrain.promise
            : Promise.resolve([] as readonly unknown[]);
        const initialPendingReleases = [...this.pendingEncryptedRoostReleases].map(
          (entry) => entry.settled
        );
        this.encryptedWorkspaceClosed = Promise.all([
          drainPromise,
          Promise.allSettled(unsettledTransientOps),
          Promise.allSettled(initialPendingReleases),
        ])
          .then(async ([errors]) => {
            for (const error of errors) {
              this.recordEncryptedRoostHandleError(error);
            }
            while (
              this.pendingEncryptedRoostReleases.size > 0 &&
              !this.unresolvedEncryptedRoostHandleError
            ) {
              await Promise.allSettled(
                [...this.pendingEncryptedRoostReleases].map((entry) => entry.settled)
              );
            }
            if (
              this.unresolvedEncryptedRoostHandleError ||
              this.pendingEncryptedRoostReleases.size > 0 ||
              this.activeTransientSessionOps.size > 0
            ) {
              return false;
            }
            await this.closeEncryptedWorkspace();
            return true;
          })
          .catch((error) => {
            this.logger.warn(
              `[${this.workspaceId}] Deferred encrypted workspace close failed: ${formatErrorMessage(error)}`
            );
            return false;
          });
      }
      if (
        nonDeferrableFailureCount === 0 &&
        cleanupFailure &&
        !this.unresolvedEncryptedRoostHandleError &&
        this.encryptedWorkspaceClosed
      ) {
        this.deferredEncryptedRoostDrain = this.encryptedWorkspaceClosed;
        this.deferredEncryptedRoostCleanupErrors.add(cleanupFailure);
      }
    } else {
      await this.closeEncryptedWorkspace();
    }
    if (cleanupFailure) throw cleanupFailure;
  }

  publishPromptSuggestion(
    machineId: MachineId,
    sessionId: SessionId,
    suggestion: LodyPromptSuggestion
  ): void {
    this.promptSuggestions?.state.publish(machineId, { ...suggestion, sessionId });
  }

  configureMachineMonitor(
    machineId: MachineId,
    snapshotProvider: () => Promise<import('@lody/shared').MachineMonitorSnapshot>
  ): void {
    this.machineMonitorRuntime?.configure(machineId, snapshotProvider);
  }

  clearMachineMonitorProvider(): void {
    this.machineMonitorRuntime?.clearProvider();
  }

  /** Session ids whose doc is currently cached, whoever opened it. */
  cachedSessionDocIds(): SessionId[] {
    return Array.from(this.sessions.keys());
  }

  /** When a cached Session doc was last handed to a caller; `undefined` if it is not cached. */
  cachedSessionDocLastAccessMs(sessionId: SessionId): number | undefined {
    return this.sessions.has(sessionId) ? this.sessionDocLastAccessMs.get(sessionId) : undefined;
  }

  /**
   * A read-only remote view of an idle native Session: only when native mode is
   * on and this process holds no replica of it. Callers fall back to the
   * replica otherwise. Reads through it never open, adopt or arm the document.
   */
  async openIdleSessionReader(sessionId: SessionId) {
    if (
      !this.nativeMeta ||
      this.usesPrivateSessionProvider(sessionId) ||
      this.peekSessionDoc(sessionId)
    )
      return undefined;
    const roomId = getSessionRoomId(sessionId);
    if (!isNativeSessionDocId(roomId)) return undefined;
    const record = await this.repo.getDocMeta(roomId);
    const meta = record?.meta as Pick<SessionMeta, 'historyBackend'> | undefined;
    if (!meta || resolveSessionHistoryBackendKind(meta) !== 'loro') return undefined;
    return openNativeSessionReader(this.workspaceId, roomId);
  }

  /** True when `docId` exists in workspace repo metadata and is not deleted. */
  async hasAliveDoc(docId: string): Promise<boolean> {
    return isAliveDocMetaRecord(await this.repo.getDocMeta(docId));
  }

  /** Return the metadata payload for an existing, non-deleted document, else `undefined`. */
  async getAliveDocMeta<T extends Record<string, unknown> = Record<string, unknown>>(
    docId: string
  ): Promise<T | undefined> {
    const record = await this.repo.getDocMeta(docId);
    if (!isAliveDocMetaRecord(record)) return undefined;
    return record.meta as T | undefined;
  }

  /** A cached, live Session doc without opening one or counting as an access. */
  peekSessionDoc(sessionId: SessionId): SessionDocument | undefined {
    const sessionDoc = this.sessions.get(sessionId);
    return sessionDoc && !sessionDoc.isDestroyed ? sessionDoc : undefined;
  }

  /** Whether `cleanSessionDoc` is currently tearing down this Session's cached doc. */
  isSessionDocCleaning(sessionId: SessionId): boolean {
    return this.sessionDocCleanup.has(sessionId);
  }

  cleanSessionDoc(sessionId: SessionId, options: { preserveStatus?: boolean } = {}): Promise<void> {
    const active = this.sessionDocCleanup.get(sessionId);
    if (active) return active;
    const cleanup = (async () => {
      const pending = this.pendingSessionDocs.get(sessionId);
      if (pending) await pending.catch(() => undefined);
      const sessionDoc = this.sessions.get(sessionId);
      if (sessionDoc) {
        await sessionDoc.destroy(options);
        if (this.sessions.get(sessionId) === sessionDoc) {
          this.sessions.delete(sessionId);
          this.sessionDocLastAccessMs.delete(sessionId);
          this.nativeRoost?.onSessionDocClosed(sessionId);
          this.logger.debug(`[${sessionId}] Session doc released (${this.sessions.size} cached)`);
        }
      }
    })();
    this.sessionDocCleanup.set(sessionId, cleanup);
    void cleanup
      .finally(() => {
        if (this.sessionDocCleanup.get(sessionId) === cleanup)
          this.sessionDocCleanup.delete(sessionId);
      })
      .catch(() => undefined);
    return cleanup;
  }
}

export interface LoroDocument<Doc, Meta> {
  roomId: string;
  init: () => Promise<void>;
  destroy: (options?: { preserveStatus?: boolean }) => Promise<void>;
  getMetaState: () => Promise<Meta | undefined>;
  getDocState: () => Promise<Doc | undefined>;
}

type SessionDocInitialState = {
  session?: {
    id?: SessionId;
  };
  history?: SessionHistoryInput[];
  forkOperation?: SessionForkOperation;
};

const configOptionValuesEqual = (
  left: SessionAcpRuntimeConfigSnapshot['configOptionValues'],
  right: SessionAcpRuntimeConfigSnapshot['configOptionValues']
): boolean => {
  if (left === right) return true;
  if (!left || !right) return false;
  const leftKeys = Object.keys(left);
  return (
    leftKeys.length === Object.keys(right).length &&
    leftKeys.every((key) => left[key] === right[key])
  );
};

const acpRuntimeConfigEqual = (
  left: SessionAcpRuntimeConfigSnapshot,
  right: Omit<SessionAcpRuntimeConfigSnapshot, 'revision'>
): boolean =>
  left.acpSessionId === right.acpSessionId &&
  left.basedOnUserTurnId === right.basedOnUserTurnId &&
  left.modeId === right.modeId &&
  left.modelId === right.modelId &&
  JSON.stringify(
    left.availableCommands?.map(({ name, description }) => ({ name, description }))
  ) ===
    JSON.stringify(
      right.availableCommands?.map(({ name, description }) => ({ name, description }))
    ) &&
  configOptionValuesEqual(left.configOptionValues, right.configOptionValues);

/**
 * Hard cap on how long a queued message can hold the head-of-queue dispatch lock
 * via `isEditing`. If the editing client never releases (hard close, crash, killed
 * tab), the CLI dispatches the message anyway after this window. See
 * `popMessageQueue`.
 */
const EDITING_LEASE_MS = 5 * 60 * 1000;

/**
 * Subscribe to any session change for a composed session document: control fields
 * from the control-plane Mirror plus history from the session-data observation. A
 * document that was not composed through `composeSessionData` throws.
 */
export function subscribeSessionChanges(
  sessionDoc: Pick<SessionDocument, 'subscribeAll'> &
    Partial<Pick<SessionDocument, 'subscribeControl' | 'getSessionBackend'>>,
  listener: () => void,
  backend?: Pick<SessionHistoryReadPort, 'subscribeHistory'>
): () => void {
  const backendAccessor = sessionDoc.getSessionBackend;
  backend ??= backendAccessor?.call(sessionDoc);
  if (!backend && typeof backendAccessor === 'function') {
    throw new Error('Session backend is not bound for session changes');
  }
  if (backend && sessionDoc.subscribeControl) {
    const unsubscribeControl = sessionDoc.subscribeControl(listener);
    const unsubscribeHistory = backend.subscribeHistory(listener);
    return () => {
      unsubscribeControl();
      unsubscribeHistory();
    };
  }
  return sessionDoc.subscribeAll(listener);
}

export class SessionDocument implements LoroDocument<Omit<SessionDocMeta, 'history'>, SessionMeta> {
  private static readonly activityWritesByRepo = new WeakMap<LoroRepo, ConcurrentQueue<string>>();

  private get activityWrites(): ConcurrentQueue<string> {
    let queue = SessionDocument.activityWritesByRepo.get(this.repo);
    if (!queue) {
      queue = new ConcurrentQueue<string>(Infinity);
      SessionDocument.activityWritesByRepo.set(this.repo, queue);
    }
    return queue;
  }

  private mirror: SessionControlPlaneMirror | null = null;
  handle: RepoDocHandle | null = null;
  docSub: RepoRoomSubscription | null = null;
  // Detached-aware 'streams' binding view of `docSub` (see streamsRoomBinding);
  // all status reads and sync waits go through it, never the classic surface.
  private docBinding: StreamsRoomBinding | null = null;
  private detachDocRoomStatusListener: (() => void) | null = null;
  private readonly docRoomStatusListeners = new Set<(status: RepoTransportRoomStatus) => void>();
  private historyAutoReadHandle: AutoMarkLatestUserHistoryAsReadHandle | null = null;
  private modelSummary: ReturnType<typeof attachSessionModelSummary> | null = null;
  /** Serialize async ACP runtime patches so history reads cannot race a newer patch. */
  private acpRuntimeConfigPatchSerial: Promise<unknown> = Promise.resolve();
  private destroyed = false;
  /** Backend bound during initialization; subscriptions must use this instance. */
  private sessionBackendInstance: SessionBackend | null = null;
  /**
   * CRDT-neutral read/write seam over the same doc and the Mirror's one shared
   * writer. Business callers use this instead of raw history callbacks; Loro,
   * Mirror and container ids stay inside the adapter.
   */
  private sessionDataInstance: LoroSessionData | null = null;

  get isDestroyed(): boolean {
    return this.destroyed;
  }
  private remoteSyncReady: Promise<void> = Promise.resolve();
  private docRoomJoinSettled: Promise<void> = Promise.resolve();
  private resolveDocRoomJoin: (() => void) | null = null;
  roomId: string = '';
  constructor(
    private repo: LoroRepo,
    public sessionId: SessionId,
    /**
     * Evicts the doc from the repo cache AND invalidates the local data-plane
     * room bound to the old instance. Injected rather than calling
     * `repo.unloadDoc` directly so the two can never be separated — see
     * `LoroDocumentManager.unloadDocRoom`.
     */
    private unloadDocRoom: (docId: string) => Promise<void>,
    private logger: Logger = getLogger('loro'),
    readonly historyBackendFactory?: SessionBackendFactory,
    readonly encryptedRepositoryDirectory?: string,
    readonly onRoostHistoryCommit?: (localStreamId?: string) => void,
    readonly syncRoostHistory?: (options?: {
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    }) => Promise<boolean>,
    readonly wakeRoostHistory?: () => void,
    readonly transientRemoteSyncTimeoutMs?: number,
    readonly workspaceId?: WorkspaceId,
    readonly verifyEncryptedUserPrimary?: (input: {
      readonly sessionId: string;
      readonly businessId: string;
      readonly content: Record<string, unknown>;
      readonly targetMachineId?: string;
    }) => boolean | number
  ) {
    this.roomId = getSessionRoomId(this.sessionId);
  }

  get historyBackend(): SessionHistoryBackendKind | undefined {
    return this.sessionBackendInstance?.kind;
  }

  /**
   * Compose the control-plane Mirror, the one shared writer and the session-data
   * seam over an opened doc. This is the only production composition; a document
   * that has not been composed here has no `sessionData` and no control Mirror.
   * `init()` calls it with the opened handle; tests call it with a fixture doc.
   */
  composeSessionData(
    doc: LoroDoc,
    initialState?: SessionDocInitialState,
    options: { historyBackend?: SessionHistoryBackendKind } = {}
  ): void {
    this.modelSummary?.dispose();
    this.modelSummary = null;
    this.historyAutoReadHandle?.dispose();
    this.historyAutoReadHandle = null;
    this.sessionDataInstance?.dispose();
    this.sessionDataInstance = null;
    this.mirror?.dispose();
    const initialHistory = initialState?.history ?? [];
    const mergedSession = initialState?.session
      ? { ...initialState.session, id: this.sessionId }
      : { id: this.sessionId };
    const controlInitialState = { ...(initialState ?? {}) } as Record<string, unknown>;
    delete controlInitialState.history;
    this.mirror = createSessionControlPlaneMirror({
      doc,
      initialState: {
        ...controlInitialState,
        session: mergedSession,
      } as SessionControlPlaneState,
    });
    try {
      // The control plane is shared by every backend, but history storage is not.
      // A Roost session must not construct a Loro reader/writer while opening a
      // long conversation; the registered backend owns that history surface.
      if ((options.historyBackend ?? LEGACY_SESSION_HISTORY_BACKEND) !== 'loro') {
        if (initialHistory.length > 0) {
          throw new Error(
            `Cannot seed history through the Loro document for backend ${options.historyBackend}`
          );
        }
        this.sessionDataInstance = null;
        return;
      }
      // Seed a brand-new document's history through the shared writer. A persisted
      // document already holds its history; the control Mirror never reads it.
      const writer = createHistoryWriter(doc);
      if (initialHistory.length > 0 && doc.getList('history').length === 0) {
        writer.update(() => initialHistory);
      }
      this.sessionDataInstance = createLoroSessionData({
        sessionId: this.sessionId,
        doc,
        // One writer instance owns local history writes; the control Mirror never
        // materializes history.
        writer,
        // The composed history import binds its cursor through the control plane:
        // the adapter reads/writes the cursor in the same synchronous block as
        // the history write, with no await gap.
        historyImportCursor: {
          read: () => this.mirror?.getState().externalHistoryCursor,
          write: (cursor) => {
            this.mirror?.setState({
              externalHistoryCursor: cursor as SessionExternalHistoryCursorDocState,
            });
          },
        },
      });
    } catch (error) {
      this.sessionDataInstance?.dispose();
      this.sessionDataInstance = null;
      this.mirror?.dispose();
      this.mirror = null;
      throw error;
    }
  }

  /**
   * Arm the auto-read observe policy (mark the latest unread user turn seen).
   *
   * Deliberately separate from storage composition: a read-only open
   * (`init({ skipAutoRead: true })`, the temporary-snapshot path) composes the
   * reader/writer without arming a write observer, so opening a doc cannot
   * change it. Normal `init`/`initOffline` arm it explicitly. Idempotent.
   */
  get agentWrites(): SessionAgentWrites {
    if (!this.sessionDataInstance) throw new Error('SessionDocument not initialized');
    return createSessionAgentWrites(this.sessionDataInstance.writer);
  }

  /**
   * Return the backend selected when this document was opened. The binding is
   * stable for the document lifetime, so synchronous waiters can subscribe
   * without resolving a factory or re-reading metadata.
   */
  getSessionBackend(): SessionBackend | undefined {
    return this.sessionBackendInstance ?? undefined;
  }

  attachAutoRead(): void {
    if (this.historyAutoReadHandle) return;
    this.historyAutoReadHandle = attachAutoMarkLatestUserHistoryAsRead(this.sessionData, (id) =>
      this.agentWrites.markTurnSeen(id)
    );
  }

  /**
   * Project the latest assistant model into catalog metadata. Armed with the
   * other write observers, never with a temporary snapshot open.
   */
  attachModelSummary(): void {
    if (this.modelSummary) return;
    this.modelSummary = attachSessionModelSummary(
      {
        subscribe: (listener) => {
          const observation = this.sessionData.history.observe(() => listener());
          return () => observation.unsubscribe();
        },
        latestModel: () => latestSessionModelFromReader(this.sessionData.history),
      },
      async (lastModel, active) => {
        const current = await this.repo.getDocMeta(this.roomId);
        const meta = current?.meta as SessionMeta | undefined;
        // Hidden fork targets and deleted sessions must never be published by a projection.
        if (!active() || !current || isLoroRepoDocDeleted(current) || meta?.id !== this.sessionId)
          return false;
        if (JSON.stringify(meta.lastModel) !== JSON.stringify(lastModel)) {
          await this.repo.upsertDocMeta(this.roomId, { lastModel });
        }
        return true;
      },
      () =>
        this.logger.warn(
          `[${this.sessionId}] Failed to publish model summary; retry on next history change`
        )
    );
    if (this.sessionData.history.count() > 0) void this.modelSummary.sync();
  }

  /** Re-run the projection once a catalog row the publisher previously skipped exists. */
  async syncModelSummary(): Promise<void> {
    await this.modelSummary?.flush();
  }

  /** Publish the latest assistant model for a backend-owned history store. */
  async setLastModel(lastModel: SessionMeta['lastModel']): Promise<void> {
    if (!this.mirror) {
      throw new Error('SessionDocument not initialized');
    }
    const current = await this.repo.getDocMeta(this.roomId);
    if (isLoroRepoDocDeleted(current)) return;
    const meta = current?.meta as SessionMeta | undefined;
    if (meta?.id !== undefined && meta.id !== this.sessionId) return;
    if (JSON.stringify(meta?.lastModel) === JSON.stringify(lastModel)) return;
    await this.repo.upsertDocMeta(this.roomId, { lastModel });
  }

  /**
   * The domain seam for session history. Callers express business operations
   * (`appendTurn`, `setTurnField`, `respondPermission`, ...) and never see the
   * Loro doc, the Mirror, or a container id.
   */
  get sessionData(): LoroSessionData {
    if (!this.sessionDataInstance) throw new Error('SessionDocument not initialized');
    return this.sessionDataInstance;
  }

  /**
   * Subscribe to any session change: control fields (through the control-plane
   * Mirror) and history (through the gap-free reader observation). Callers that
   * only care about control state can use `mirror.subscribe` directly.
   */
  subscribeAll(listener: () => void): () => void {
    if (!this.mirror) throw new Error('SessionDocument not initialized');
    const history = this.sessionBackendInstance?.history ?? this.sessionData.history;
    let disposed = false;
    const unsubscribeMirror = this.subscribeControl(() => {
      if (!disposed) listener();
    });
    const observation = history.observe(() => {
      if (!disposed) listener();
    });
    void observation.initial.catch(() => {});
    void (observation as { readonly initialPage?: Promise<unknown> }).initialPage?.catch(() => {});
    return () => {
      if (disposed) return;
      disposed = true;
      unsubscribeMirror();
      observation.unsubscribe();
    };
  }

  subscribeControl(listener: () => void): () => void {
    if (!this.mirror) throw new Error('SessionDocument not initialized');
    return this.mirror.subscribe(listener);
  }

  async init(
    options: {
      skipAutoRead?: boolean;
      historyBackend?: SessionHistoryBackendKind;
      /** False reads only the local replica and never joins the cloud room. */
      remoteSync?: boolean;
    } = {}
  ) {
    this.destroyed = false;
    try {
      this.handle = await this.repo.openPersistedDoc(this.roomId);
      const historyBackend = await this.resolveHistoryBackend(options.historyBackend);
      // Create the mirror before remote sync completes so dispatch watchers can subscribe
      // immediately; the room join continues in the background and remote changes merge later.
      this.composeSessionData(this.handle.doc, undefined, {
        historyBackend,
      });
      this.sessionBackendInstance = await createSessionBackend(this, { historyBackend });
      await this.sessionBackendInstance.initialize({ skipAutoRead: options.skipAutoRead === true });
      if (options.remoteSync !== false) this.remoteSyncReady = this.startDocRoomSync();
    } catch (error) {
      await this.abortInitialization();
      throw error;
    }
  }

  /**
   * Returns a promise that resolves when the initial remote sync completes
   * (or when the sync timeout expires). Resolves immediately if sync already finished.
   */
  async waitForRemoteSync(): Promise<void> {
    await this.remoteSyncReady;
  }

  async ensureDocRoomJoined(): Promise<void> {
    if (this.destroyed) {
      return;
    }

    if (!this.docSub) {
      this.remoteSyncReady = this.startDocRoomSync();
    }

    await this.remoteSyncReady;
  }

  getDocRoomStatus(): RepoTransportRoomStatus | undefined {
    return this.docBinding?.status;
  }

  onDocRoomStatusChange(listener: (status: RepoTransportRoomStatus) => void): () => void {
    this.docRoomStatusListeners.add(listener);
    const status = this.getDocRoomStatus();
    if (status) {
      listener(status);
    }
    return () => {
      this.docRoomStatusListeners.delete(listener);
    };
  }

  private attachDocRoomStatusSource(binding: StreamsRoomBinding): void {
    this.detachDocRoomStatusListener?.();
    this.detachDocRoomStatusListener = binding.onStatusChange((status) => {
      this.emitDocRoomStatus(status);
    });
    if (binding.status) {
      this.emitDocRoomStatus(binding.status);
    }
  }

  private emitDocRoomStatus(status: RepoTransportRoomStatus): void {
    for (const listener of Array.from(this.docRoomStatusListeners)) {
      listener(status);
    }
  }

  async rejoinDocRoom(): Promise<void> {
    if (this.destroyed) {
      return;
    }

    if (!this.docSub) {
      await this.ensureDocRoomJoined();
      return;
    }

    if (this.docSub.rejoin) {
      await this.docSub.rejoin();
    }
  }

  /**
   * Initialize without joining any transport rooms.
   * This is intended for tests or fully-offline usage.
   */
  async initOffline(
    initialState?: SessionDocInitialState,
    options: { historyBackend?: SessionHistoryBackendKind } = {}
  ) {
    this.destroyed = false;
    try {
      this.handle = await this.repo.openPersistedDoc(this.roomId);
      const historyBackend = await this.resolveHistoryBackend(options.historyBackend);
      this.docSub?.unsubscribe();
      this.docSub = null;
      this.docBinding = null;
      this.detachDocRoomStatusListener?.();
      this.detachDocRoomStatusListener = null;
      this.composeSessionData(this.handle.doc, initialState, {
        historyBackend,
      });
      this.sessionBackendInstance = await createSessionBackend(this, { historyBackend });
      await this.sessionBackendInstance.initialize({ skipAutoRead: false });
    } catch (error) {
      await this.abortInitialization();
      throw error;
    }
  }

  private async resolveHistoryBackend(
    requested?: SessionHistoryBackendKind
  ): Promise<SessionHistoryBackendKind> {
    if (requested) return requested;
    const record = await this.repo.getDocMeta(this.roomId);
    if (isLoroRepoDocDeleted(record)) return LEGACY_SESSION_HISTORY_BACKEND;
    return (
      (record?.meta as Partial<SessionMeta> | undefined)?.historyBackend ??
      LEGACY_SESSION_HISTORY_BACKEND
    );
  }

  /** Release every partially-created resource when backend selection/open fails. */
  private async abortInitialization(): Promise<void> {
    this.destroyed = true;
    this.resolveDocRoomJoin?.();
    this.resolveDocRoomJoin = null;
    await disposeSessionBackend(this).catch(() => {});
    this.sessionBackendInstance = null;
    this.docSub?.unsubscribe();
    this.docSub = null;
    this.docBinding = null;
    this.detachDocRoomStatusListener?.();
    this.detachDocRoomStatusListener = null;
    this.docRoomStatusListeners.clear();
    if (this.handle) {
      await this.unloadDocRoom(this.roomId).catch(() => {});
    }
    this.sessionDataInstance?.dispose();
    this.sessionDataInstance = null;
    this.modelSummary?.dispose();
    this.modelSummary = null;
    this.historyAutoReadHandle?.dispose();
    this.historyAutoReadHandle = null;
    this.mirror?.dispose();
    this.mirror = null;
    this.handle = null;
  }

  private async startDocRoomSync(): Promise<void> {
    this.resolveDocRoomJoin?.();
    let resolveJoin!: () => void;
    this.docRoomJoinSettled = new Promise<void>((resolve) => {
      resolveJoin = resolve;
    });
    const finishJoin = () => {
      if (this.resolveDocRoomJoin === finishJoin) this.resolveDocRoomJoin = null;
      resolveJoin();
    };
    this.resolveDocRoomJoin = finishJoin;

    // Join failures (typically stream_not_found while the web client is still
    // pre-creating the session doc stream in the background) retry with capped
    // exponential backoff instead of giving up after ~3s. Web-side stream
    // creation can lag by up to its 10s timeout, and a dropped join here used
    // to leave the pending-turn history wait with no live subscription.
    const MAX_JOIN_RETRIES = 8;
    const RETRY_BASE_DELAY_MS = 1_000;
    const RETRY_MAX_DELAY_MS = 30_000;

    try {
      for (let attempt = 0; attempt < MAX_JOIN_RETRIES; attempt++) {
        if (this.destroyed) {
          return;
        }

        let joinedSub: RepoRoomSubscription | null = null;
        try {
          joinedSub = await this.repo.joinDocRoom(this.roomId);
          if (this.destroyed) {
            joinedSub.unsubscribe();
            return;
          }

          // All detached-sensitive reads go through the 'streams' binding: the
          // classic surface hides 'detached' (reports it as 'disconnected') and
          // throws on a room with no routed transports at all.
          const binding = streamsRoomBinding(joinedSub);
          this.docSub = joinedSub;
          this.docBinding = binding;
          finishJoin();
          this.attachDocRoomStatusSource(binding);
          // No transport attached (deliberately offline): the room stays pending
          // and `firstSyncedWithRemote` cannot settle. Skip the bounded wait
          // instead of burning the timeout; loro-repo resumes the sync when a
          // transport attaches later.
          if (binding.status === 'detached') {
            return;
          }
          // Best effort: a timeout continues offline-first, so this keeps a
          // short budget rather than SYNC_CONFIRMATION_TIMEOUT_MS.
          const syncDocTimeoutMs = readTimeoutEnv('LODY_LORO_SYNC_DOC_TIMEOUT_MS', 8_000);
          const timeoutMessage = `Timeout waiting for session doc initial sync (room=${this.roomId})`;
          await withTimeout(binding.firstSyncedWithRemote, syncDocTimeoutMs, timeoutMessage);
          return; // Success
        } catch (error) {
          const errMsg = formatErrorMessage(error);
          const timedOut =
            error instanceof Error &&
            error.message === `Timeout waiting for session doc initial sync (room=${this.roomId})`;

          if (timedOut) {
            this.logger.debug(
              `[${this.sessionId}] Session doc initial sync timed out, continuing offline-first; room recovery is managed by loro-repo: ${errMsg}`
            );
            return;
          }

          // Only retry when joinDocRoom itself failed before returning a room subscription.
          // Initial sync recovery for returned subscriptions is handled by loro-repo.
          if (!joinedSub && attempt < MAX_JOIN_RETRIES - 1) {
            const delayMs = Math.min(
              RETRY_BASE_DELAY_MS * Math.pow(2, attempt),
              RETRY_MAX_DELAY_MS
            );
            this.logger.debug(
              `[${this.sessionId}] joinDocRoom failed (attempt ${attempt + 1}/${MAX_JOIN_RETRIES}), retrying in ${delayMs}ms: ${errMsg}`
            );
            // Use unref() so the timer doesn't keep the process alive during fast cleanup
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, delayMs);
              if (typeof timer === 'object' && 'unref' in timer) {
                timer.unref();
              }
            });
            if (this.destroyed) {
              return;
            }
            continue;
          }

          this.logger.debug(
            `[${this.sessionId}] Session doc initial sync unavailable, continuing offline-first; room recovery is managed by loro-repo: ${errMsg}`
          );
          // Report stream_not_found errors to error tracking for root cause analysis.
          if (errMsg.includes('stream_not_found')) {
            void captureException(error, {
              component: 'loro-doc-sync',
              extra: {
                sessionId: this.sessionId,
                roomId: this.roomId,
                errorMessage: errMsg,
              },
            });
          }
          return;
        }
      }
    } finally {
      finishJoin();
    }
  }

  /**
   * Shallow user-turn index for control writes that need a history precondition
   * synchronously (ACP runtime config must stay targeted). Reads only `role`/`id`
   * scalars, never a turn body.
   */
  private shallowUserTurns(): { indexById: Map<string, number>; latestIndex: number } {
    const indexById = new Map<string, number>();
    let latestIndex = -1;
    const list = this.handle?.doc.getList('history');
    if (!list) return { indexById, latestIndex };
    for (let index = 0; index < list.length; index += 1) {
      const value = list.get(index);
      if (!isContainer(value) || value.kind() !== 'Map') continue;
      const map = value as LoroMap;
      if (map.get('role') !== 'user') continue;
      const id = map.get('id');
      if (typeof id === 'string') indexById.set(id, index);
      latestIndex = index;
    }
    return { indexById, latestIndex };
  }

  private shallowLatestTurnId(role: 'user' | 'assistant'): string | undefined {
    const list = this.handle?.doc.getList('history');
    if (!list) return undefined;
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const value = list.get(index);
      if (!isContainer(value) || value.kind() !== 'Map') continue;
      const map = value as LoroMap;
      if (map.get('role') !== role) continue;
      const id = map.get('id');
      if (typeof id === 'string') return id;
    }
    return undefined;
  }

  /** Control state only. Full history is an explicit sessionData.history.readAll(). */
  async getDocState(): Promise<Omit<SessionDocMeta, 'history'> | undefined> {
    if (!this.mirror) {
      throw new Error('SessionDocument not initialized');
    }
    const state = this.mirror.getState();

    return {
      session: state.session,
      mq: state.mq as SessionDocMeta['mq'],
      // These roots follow the owner independently of history. Observation
      // never makes a versioned row executable by the legacy watcher.
      inputQueue: state.inputQueue,
      inputQueueHeads: state.inputQueueHeads,
      inputQueueClaims: state.inputQueueClaims,
      inputQueueReceipts: state.inputQueueReceipts,
      inputQueueOffers: state.inputQueueOffers,
      humanInputReceipts: state.humanInputReceipts as SessionDocMeta['humanInputReceipts'],
      cancelRequest: state.cancelRequest as SessionDocMeta['cancelRequest'],
      forkOperation: state.forkOperation as SessionDocMeta['forkOperation'],
      notification: state.notification,
      preview: state.preview as SessionDocMeta['preview'],
      externalHistoryCursor: state.externalHistoryCursor as SessionDocMeta['externalHistoryCursor'],
      acpRuntimeConfig: state.acpRuntimeConfig as SessionDocMeta['acpRuntimeConfig'],
      workItems: state.workItems as SessionDocMeta['workItems'],
    };
  }

  upsertBotWorkItem(
    workItemId: string,
    updater: (
      existing: import('@lody/shared').BotWorkItemDoc | undefined
    ) => import('@lody/shared').BotWorkItemDoc
  ): import('@lody/shared').BotWorkItemDoc {
    if (!this.mirror) throw new Error('SessionDocument not initialized');
    const existing = this.mirror.getState().workItems?.[workItemId] as
      | import('@lody/shared').BotWorkItemDoc
      | undefined;
    const next = updater(existing);
    this.mirror.setState((draft) => {
      draft.workItems ??= {};
      draft.workItems[workItemId] = next;
    });
    return next;
  }

  /** Trusted human send only; generic history writes/imports never author this outbox. */
  recordHumanInputReceipt(inputId: string, userId: string): void {
    if (!this.mirror) throw new Error('SessionDocument not initialized');
    if (this.mirror.getState().humanInputReceipts?.[inputId]?.userId === userId) return;
    this.mirror.setState((draft) => {
      draft.humanInputReceipts ??= {};
      draft.humanInputReceipts[inputId] = { userId };
    });
  }

  async waitUntilSynced(
    options: { timeoutMs?: number; skipRoostHistory?: boolean } = {}
  ): Promise<boolean> {
    const timeoutMs =
      options.timeoutMs ?? readTimeoutEnv('LODY_LORO_WAIT_DOC_SYNC_TIMEOUT_MS', 4_000);
    const deadline = Date.now() + timeoutMs;
    const timeoutMessage = `Timeout waiting for session doc pending writes (room=${this.roomId})`;

    if (!this.docBinding && !this.destroyed) {
      try {
        await withTimeout(
          this.docRoomJoinSettled,
          Math.max(1, deadline - Date.now()),
          timeoutMessage
        );
      } catch (error) {
        this.logger.debug(
          `[${this.sessionId}] Session doc room join did not settle before sync wait: ${formatErrorMessage(error)}`
        );
        return false;
      }
    }

    const binding = this.docBinding;
    if (!binding) {
      return false;
    }

    // A room that is reconnecting/disconnected/errored cannot confirm pending
    // writes within any bounded wait — recovery is loro-repo's job on its own
    // schedule. 'detached' means the 'streams' transport is not attached at
    // all (deliberately offline), which cannot confirm either. Answer "not
    // confirmed" immediately instead of burning the timeout on every call
    // while offline. 'connecting' is excluded: a healthy first join can still
    // complete within the wait.
    const status = binding.status;
    if (
      status === 'reconnecting' ||
      status === 'disconnected' ||
      status === 'error' ||
      status === 'detached'
    ) {
      this.logger.debug(
        `[${this.sessionId}] Skipping session doc sync wait: doc room is ${status} (room=${this.roomId})`
      );
      return false;
    }

    try {
      const remainingBeforeControl = deadline - Date.now();
      if (remainingBeforeControl <= 0) return false;
      await withTimeout(binding.waitUntilSynced(), remainingBeforeControl, timeoutMessage);
      if (
        !options.skipRoostHistory &&
        this.sessionBackendInstance?.kind === 'roost' &&
        this.syncRoostHistory
      ) {
        await this.sessionBackendInstance.flushLocalWrites();
        const remainingForRoost = deadline - Date.now();
        if (remainingForRoost <= 0) return false;
        return await this.syncRoostHistory({ timeoutMs: remainingForRoost });
      }
      return true;
    } catch (error) {
      this.logger.debug(
        `[${this.sessionId}] Session doc pending writes were not confirmed before continuing: ${formatErrorMessage(
          error
        )}`
      );
      return false;
    }
  }

  async getMetaState(): Promise<SessionMeta | undefined> {
    return await getAliveDocMeta<SessionMeta>(this.repo, this.roomId);
  }

  async getQueuePromotionRecord(
    operationId: string
  ): Promise<SessionQueuePromotionRecord | undefined> {
    return (await this.getMetaState())?.queuePromotionLedger?.[operationId];
  }

  /**
   * Persist queue promotion progress as a bounded receipt. The history and
   * queue live in different CRDT roots, so this receipt is the recovery point
   * between those writes. Keeping the last 64 receipts prevents metadata from
   * growing with the lifetime of a long-running session.
   */
  async setQueuePromotionRecord(
    operationId: string,
    record: SessionQueuePromotionRecord | undefined
  ): Promise<void> {
    const current = await this.getMetaState();
    const ledger = { ...(current?.queuePromotionLedger ?? {}) };
    if (record) ledger[operationId] = record;
    else delete ledger[operationId];
    const entries = Object.entries(ledger);
    const bounded = Object.fromEntries(entries.slice(Math.max(0, entries.length - 64)));
    await this.repo.upsertDocMeta(this.roomId, {
      queuePromotionLedger: bounded,
    } satisfies Partial<SessionMeta>);
  }

  async getSteerTurnStatuses(): Promise<SessionMeta['steerTurnStatuses']> {
    return (await this.getMetaState())?.steerTurnStatuses;
  }

  async replaceSteerTurnStatuses(statuses: SessionMeta['steerTurnStatuses']): Promise<void> {
    await this.repo.upsertDocMeta(this.roomId, {
      steerTurnStatuses: statuses,
    } satisfies Partial<SessionMeta>);
  }

  async getSteerOperationRecord(
    operationId: string
  ): Promise<SessionSteerOperationRecord | undefined> {
    return (await this.getMetaState())?.steerOperationLedger?.[operationId];
  }

  async getSteerOperationLedger(): Promise<SessionMeta['steerOperationLedger']> {
    return (await this.getMetaState())?.steerOperationLedger;
  }

  async setSteerOperationRecord(
    operationId: string,
    record: SessionSteerOperationRecord | undefined
  ): Promise<void> {
    if (record && record.operationId !== operationId) {
      throw new Error(`Steer operation id does not match ledger key ${operationId}`);
    }
    const current = await this.getMetaState();
    const ledger = { ...(current?.steerOperationLedger ?? {}) };
    if (record) ledger[operationId] = record;
    else delete ledger[operationId];

    const records = Object.entries(ledger);
    if (records.length > 128) {
      const settled = records
        .filter(([, entry]) => entry.phase === 'settled')
        .sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      for (const [id] of settled.slice(0, Math.max(0, records.length - 128))) delete ledger[id];
    }
    await this.repo.upsertDocMeta(this.roomId, {
      steerOperationLedger: ledger,
    } satisfies Partial<SessionMeta>);
  }

  getForkOperation(): SessionForkOperation | undefined {
    if (!this.mirror) {
      throw new Error('SessionDocument not initialized');
    }
    const parsed = SessionForkOperationSchema.safeParse(this.mirror.getState().forkOperation);
    return parsed.success ? parsed.data : undefined;
  }

  setForkOperation(operation: SessionForkOperation | undefined): void {
    if (!this.mirror) {
      throw new Error('SessionDocument not initialized');
    }
    if (!operation) {
      if (!this.handle) {
        throw new Error('SessionDocument not initialized');
      }
      // Loro root containers are permanent. Clear the operation's fields while
      // keeping the root map available for a later fork on this Session.
      this.handle.doc.getMap('forkOperation').clear();
      this.handle.doc.commit();
      return;
    }
    this.mirror.setState((prev) => {
      prev.forkOperation = operation;
      return prev;
    });
  }

  applyAcpRuntimeConfigPatch(
    basedOnUserTurnId: string,
    patch: SessionAcpRuntimeConfigPatch
  ): Promise<boolean> {
    return this.enqueueAcpRuntimeConfigPatch(() => basedOnUserTurnId, patch);
  }

  /**
   * Applies a patch observed outside any turn to the snapshot of the same ACP session, at
   * that snapshot's own user turn. Without such a snapshot the next turn's run-config
   * capture carries the value, so nothing is written.
   */
  applyAcpRuntimeConfigPatchToCurrentSnapshot(
    patch: SessionAcpRuntimeConfigPatch
  ): Promise<boolean> {
    return this.enqueueAcpRuntimeConfigPatch(
      (current) =>
        current?.acpSessionId === patch.acpSessionId ? current.basedOnUserTurnId : undefined,
      patch
    );
  }

  private enqueueAcpRuntimeConfigPatch(
    resolveBasedOnUserTurnId: (
      current: SessionAcpRuntimeConfigSnapshot | undefined
    ) => string | undefined,
    patch: SessionAcpRuntimeConfigPatch
  ): Promise<boolean> {
    const next = this.acpRuntimeConfigPatchSerial.then(async () => {
      if (!this.mirror) {
        throw new Error('SessionDocument not initialized');
      }

      const durablePatch: SessionAcpRuntimeConfigPatch =
        patch.configOptionValues === undefined
          ? patch
          : {
              ...patch,
              configOptionValues: Object.fromEntries(
                Object.entries(patch.configOptionValues).filter(
                  ([configId]) => !isSensitiveAcpConfigOptionId(configId)
                )
              ),
            };

      const history = this.sessionBackendInstance?.history ?? this.sessionDataInstance?.history;
      if (!history) {
        throw new Error('Session history is not initialized');
      }
      const count = await history.count();
      const rows = await history.readDirectory(0, count);
      const userTurnIndex = new Map<string, number>();
      let latestUserTurnIndex = -1;
      for (const [idx, row] of rows.entries()) {
        if (row.state !== 'ready' || row.scalars?.role !== 'user' || !row.turnId) continue;
        const position = row.position ?? idx;
        userTurnIndex.set(row.turnId, position);
        latestUserTurnIndex = position;
      }

      const state = this.mirror?.getState();
      if (!state) throw new Error('SessionDocument not initialized');
      const current = state.acpRuntimeConfig as SessionAcpRuntimeConfigSnapshot | undefined;
      const basedOnUserTurnId = resolveBasedOnUserTurnId(current);
      if (basedOnUserTurnId === undefined) return false;
      const incomingTurnIndex = userTurnIndex.get(basedOnUserTurnId) ?? -1;
      if (incomingTurnIndex < 0 || incomingTurnIndex !== latestUserTurnIndex) {
        return false;
      }

      const currentTurnIndex = current ? (userTurnIndex.get(current.basedOnUserTurnId) ?? -1) : -1;
      if (currentTurnIndex > incomingTurnIndex) {
        return false;
      }

      const continuesCurrentSnapshot =
        current?.acpSessionId === durablePatch.acpSessionId &&
        current.basedOnUserTurnId === basedOnUserTurnId;
      const nextWithoutRevision: Omit<SessionAcpRuntimeConfigSnapshot, 'revision'> = {
        ...(current?.acpSessionId === durablePatch.acpSessionId &&
        current.availableCommands !== undefined
          ? { availableCommands: current.availableCommands }
          : {}),
        ...(continuesCurrentSnapshot
          ? {
              ...(current.modeId !== undefined ? { modeId: current.modeId } : {}),
              ...(current.modelId !== undefined ? { modelId: current.modelId } : {}),
              ...(current.configOptionValues !== undefined
                ? { configOptionValues: current.configOptionValues }
                : {}),
            }
          : {}),
        ...durablePatch,
        basedOnUserTurnId,
      };
      if (current && acpRuntimeConfigEqual(current, nextWithoutRevision)) {
        return false;
      }

      const nextSnapshot: SessionAcpRuntimeConfigSnapshot = {
        ...nextWithoutRevision,
        revision: (current?.revision ?? 0) + 1,
      };
      this.mirror.setState((prev) => {
        prev.acpRuntimeConfig = nextSnapshot;
        return prev;
      });
      return true;
    });
    this.acpRuntimeConfigPatchSerial = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  async markHistoryAsSeen(turnId: string): Promise<void> {
    this.logger.debug(`Marking session ${this.sessionId} history as seen`);
    if (this.sessionBackendInstance?.kind === 'roost') {
      await this.sessionBackendInstance.applyHistoryAction({
        kind: 'user-status',
        turnId,
        status: 'seen',
      });
      return;
    }
    if (!this.sessionDataInstance) throw new Error('SessionDocument not initialized');
    this.agentWrites.markTurnSeen(turnId);
  }

  async markLatestUserHistoryAsSeenIfNeeded(): Promise<void> {
    const history = this.sessionBackendInstance?.history ?? this.sessionDataInstance?.history;
    if (!history) {
      throw new Error('SessionDocument not initialized');
    }

    const count = await history.count();
    for (let position = count - 1; position >= 0; position -= 1) {
      const read = await history.readAt(position);
      if (read.state !== 'ready' || read.turn.role !== 'user') continue;
      if (resolveSessionHistoryStatus(read.turn) !== 'pending') return;
      await this.markHistoryAsSeen(read.turn.id);
      return;
    }
  }

  async clearAcpRuntimeConfig(
    preserveAcpSessionId?: ACPSessionId,
    signal?: AbortSignal
  ): Promise<void> {
    const next = this.acpRuntimeConfigPatchSerial.then(async () => {
      if (signal?.aborted || !this.mirror || !this.handle) return;
      const state = this.mirror.getState();
      const current = state?.acpRuntimeConfig;
      if (!current || Object.keys(current).length === 0) return;
      if (preserveAcpSessionId && current.acpSessionId === preserveAcpSessionId) {
        return;
      }
      this.handle.doc.getMap('acpRuntimeConfig').clear();
      this.handle.doc.commit();
    });
    this.acpRuntimeConfigPatchSerial = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private async upsertMetaIfAlive(
    patch: Partial<SessionMeta>,
    label: string,
    options?: { signal?: AbortSignal }
  ): Promise<void> {
    if (!this.mirror) {
      throw new Error('SessionDocument not initialized');
    }
    if (options?.signal?.aborted) {
      return;
    }
    const current = await withSlowOperationWarning(
      this.repo.getDocMeta(this.roomId),
      this.logger,
      'repo.getDocMeta',
      this.sessionId
    );
    if (isLoroRepoDocDeleted(current)) {
      this.logger.debug(`[${this.sessionId}] ${label}: doc deleted, skipping`);
      return;
    }
    if (options?.signal?.aborted) {
      return;
    }
    await withSlowOperationWarning(
      this.repo.upsertDocMeta(this.roomId, patch),
      this.logger,
      `repo.upsertDocMeta(${label})`,
      this.sessionId
    );
  }

  async commitAgentSwitch(
    args: {
      agentConfigId?: AgentConfigId;
      cliType: AgentConfigCliType;
      agentType: AgentType;
      acpSessionId: ACPSessionId;
      pendingAgentSwitchHandover?: SessionMeta['pendingAgentSwitchHandover'];
    },
    signal?: AbortSignal
  ): Promise<void> {
    await this.upsertMetaIfAlive(
      {
        ...(args.agentConfigId !== undefined ? { agentConfigId: args.agentConfigId } : {}),
        cliType: args.cliType,
        agentType: args.agentType,
        acpSessionId: args.acpSessionId,
        pendingAcpFork: undefined,
        pendingAgentSwitchHandover: args.pendingAgentSwitchHandover,
      },
      'commitAgentSwitch',
      { signal }
    );
  }

  async setACPSessionId(acpSessionId: ACPSessionId) {
    await this.upsertMetaIfAlive(
      {
        acpSessionId,
        pendingAcpFork: undefined,
      },
      'acpSessionId'
    );
  }

  async setTitle(title: string, source?: SessionTitleSource) {
    if (this.sessionId.startsWith('ps1_')) return;
    if (!this.mirror) {
      throw new Error('SessionDocument not initialized');
    }
    const sanitized = title?.trim();
    if (!sanitized) {
      return;
    }
    const current = await this.repo.getDocMeta(this.roomId);
    if (isLoroRepoDocDeleted(current)) return;
    const update: Partial<SessionMeta> = {
      title: sanitized,
    };
    if (source) {
      update.titleSource = source;
    }
    await this.repo.upsertDocMeta(this.roomId, update);
  }

  /**
   * Sets the title only when the current title may still be replaced, checked at
   * write time against the latest doc meta: an existing titled meta whose
   * titleSource is set and not in `allowedSources` blocks the write. This guards
   * against user renames (source 'user') racing with asynchronous title updates.
   * Returns true when the title was applied.
   */
  async setTitleIfSourceIn(
    title: string,
    source: SessionTitleSource,
    allowedSources: readonly SessionTitleSource[]
  ): Promise<boolean> {
    if (this.sessionId.startsWith('ps1_')) return false;
    if (!this.mirror) {
      throw new Error('SessionDocument not initialized');
    }
    const sanitized = title?.trim();
    if (!sanitized) {
      return false;
    }
    const current = await this.repo.getDocMeta(this.roomId);
    if (isLoroRepoDocDeleted(current)) return false;
    const currentMeta = await this.getMetaState();
    const currentTitle = currentMeta?.title?.trim();
    const currentSource = currentMeta?.titleSource;
    if (currentTitle && currentSource && !allowedSources.includes(currentSource)) {
      return false;
    }
    await this.repo.upsertDocMeta(this.roomId, { title: sanitized, titleSource: source });
    return true;
  }

  async setRepoFullName(repoFullName: string) {
    if (!this.mirror) {
      throw new Error('SessionDocument not initialized');
    }
    const sanitized = repoFullName?.trim();
    if (!sanitized) {
      return;
    }
    const current = await this.repo.getDocMeta(this.roomId);
    if (isLoroRepoDocDeleted(current)) return;
    await this.repo.upsertDocMeta(this.roomId, {
      repoFullName: sanitized,
    });
  }

  async setProject(project: ProjectRef) {
    if (!this.mirror) {
      throw new Error('SessionDocument not initialized');
    }
    const current = await this.repo.getDocMeta(this.roomId);
    if (isLoroRepoDocDeleted(current)) return;
    await this.repo.upsertDocMeta(this.roomId, { project });
  }

  /** Caller must hold the conversation's WorkspaceGitService mutation queue. */
  async setProjectRun(run: NonNullable<SessionMeta['projectRun']>) {
    if (!this.mirror) throw new Error('SessionDocument not initialized');
    const current = await this.repo.getDocMeta(this.roomId);
    if (isLoroRepoDocDeleted(current)) return;
    await this.repo.upsertDocMeta(this.roomId, projectRunMetaPatch(run));
  }

  async setBranchName(branchName: string) {
    if (!this.mirror) {
      throw new Error('SessionDocument not initialized');
    }
    const sanitized = branchName?.trim();
    if (!sanitized) {
      return;
    }
    const current = await this.repo.getDocMeta(this.roomId);
    if (isLoroRepoDocDeleted(current)) return;
    await this.repo.upsertDocMeta(this.roomId, {
      branchName: sanitized,
    });
  }

  async setIsWorktree(isWorktree: boolean) {
    if (!this.mirror) {
      throw new Error('SessionDocument not initialized');
    }
    const current = await this.repo.getDocMeta(this.roomId);
    if (isLoroRepoDocDeleted(current)) return;
    await this.repo.upsertDocMeta(this.roomId, {
      isWorktree,
    });
  }

  async setBaseBranch(baseBranch: string) {
    if (!this.mirror) {
      throw new Error('SessionDocument not initialized');
    }
    const sanitized = baseBranch?.trim();
    if (!sanitized) {
      return;
    }
    const current = await this.repo.getDocMeta(this.roomId);
    if (isLoroRepoDocDeleted(current)) return;
    await this.repo.upsertDocMeta(this.roomId, {
      baseBranch: sanitized,
    });
  }

  async setLastMessageAt(
    timestamp?: number,
    options?:
      | ComputeActivityWatermarkPatchOptions
      | ((meta: Readonly<SessionMeta> | undefined) => ComputeActivityWatermarkPatchOptions)
  ) {
    if (!this.mirror) throw new Error('SessionDocument not initialized');
    const next =
      typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : getServerNow();
    const parentSessionId = await this.activityWrites.enqueue(this.roomId, async () => {
      const current = await this.repo.getDocMeta(this.roomId);
      if (isLoroRepoDocDeleted(current)) return undefined;
      const meta = current?.meta as SessionMeta | undefined;
      // A metadata-dependent policy must see the same snapshot as the serialized write.
      const patch = computeActivityWatermarkPatch(
        meta,
        next,
        typeof options === 'function' ? options(meta) : options
      );
      if (Object.keys(patch).length > 0) {
        await this.repo.upsertDocMeta(this.roomId, patch);
      }
      return meta?.parentSessionId;
    });
    if (parentSessionId && parentSessionId !== this.sessionId) {
      await this.setParentLastMessageAt(parentSessionId, next);
    }
  }

  /**
   * Clears the "waiting on a human" marker.
   *
   * Separate from `setStatus` because the status after a permission resolves is
   * conditional (running is only restored while active presence is still owned
   * locally), while the marker must be cleared on every resolution path.
   */
  async clearAwaitingUser() {
    if (!this.mirror) {
      throw new Error('SessionDocument not initialized');
    }
    const current = await this.repo.getDocMeta(this.roomId);
    if (isLoroRepoDocDeleted(current)) return;
    const currentMeta = current?.meta as SessionMeta | undefined;
    if (currentMeta?.awaitingUserSince === undefined) {
      return;
    }
    await this.repo.upsertDocMeta(this.roomId, { awaitingUserSince: undefined });
  }

  /**
   * Rolls a child tab's activity onto its workspace's main session so the
   * workspace sorts, stays unsettled and keeps its shared worktree while any tab
   * works. Unread stays per tab: the child carries its own `unreadMessageAt`, and
   * every surface showing a whole workspace aggregates its tabs.
   */
  private async setParentLastMessageAt(parentSessionId: SessionId, timestamp: number) {
    const parentRoomId = getSessionRoomId(parentSessionId);
    return this.activityWrites.enqueue(parentRoomId, async () => {
      const parent = await this.repo.getDocMeta(parentRoomId);
      if (isLoroRepoDocDeleted(parent)) return;
      const parentMeta = parent?.meta as SessionMeta | undefined;
      const patch = computeActivityWatermarkPatch(parentMeta, timestamp, { alertUser: false });
      if (Object.keys(patch).length > 0) {
        await this.repo.upsertDocMeta(parentRoomId, patch);
      }
    });
  }

  async setContextWindowUsage(usage: SessionContextWindowUsage): Promise<void> {
    if (!this.mirror) {
      throw new Error('SessionDocument not initialized');
    }
    const size = usage.size;
    const used = usage.used;
    if (!Number.isFinite(size) || !Number.isFinite(used) || size < 0 || used < 0) {
      return;
    }
    const current = await this.repo.getDocMeta(this.roomId);
    if (isLoroRepoDocDeleted(current)) return;
    const currentUsage = (current?.meta as SessionMeta | undefined)?.contextWindowUsage;
    if (currentUsage && currentUsage.size === size && currentUsage.used === used) {
      return;
    }
    await this.repo.upsertDocMeta(this.roomId, {
      contextWindowUsage: {
        size,
        used,
      },
    });
  }

  async getStatus(): Promise<SessionStatus | undefined> {
    if (!this.mirror) {
      throw new Error('SessionDocument not initialized');
    }
    const meta = await getAliveDocMeta<SessionMeta>(this.repo, this.roomId);
    return meta?.status;
  }

  async isChat(): Promise<boolean> {
    if (!this.mirror) {
      return false;
    }
    const meta = await getAliveDocMeta<SessionMeta>(this.repo, this.roomId);
    return !!meta?.acpSessionId;
  }

  /**
   * `extraPatch` lets callers fold additional meta fields into the same
   * upsert as the status transition (e.g. dispatch pointers at turn start),
   * avoiding a chain of sequential doc-meta writes on the latency-critical path.
   */
  async setStatus(status: SessionStatus, extraPatch?: Partial<SessionMeta>) {
    if (!this.mirror) {
      throw new Error('Mirror not initialized');
    }
    this.logger.debug(
      `[${this.sessionId}] setStatus: getting current doc meta (status.type=${status.type})`
    );
    const current = await withSlowOperationWarning(
      this.repo.getDocMeta(this.roomId),
      this.logger,
      'repo.getDocMeta',
      this.sessionId
    );
    if (isLoroRepoDocDeleted(current)) {
      this.logger.debug(`[${this.sessionId}] setStatus: doc deleted, skipping`);
      return;
    }
    this.logger.debug(
      `[${this.sessionId}] setStatus: calling upsertDocMeta (status.type=${status.type})`
    );
    if (this.sessionId.startsWith('ps1_') && status.type === 'initializing') {
      status = { type: 'initializing', stage: status.stage };
    }
    const patch: Partial<SessionMeta> = { ...extraPatch, status };
    if (status.type !== 'idle') {
      patch.lastRunningSeen = getServerNow();
    }
    await withSlowOperationWarning(
      this.repo.upsertDocMeta(this.roomId, patch),
      this.logger,
      `repo.upsertDocMeta(status=${status.type})`,
      this.sessionId
    );
    this.logger.debug(`[${this.sessionId}] setStatus: upsertDocMeta complete`);
  }

  /** Publish the latest terminal projection, not a delivery queue. The UUID
   * index makes only this changed document discoverable without history scans.
   */
  async publishTerminalNotification(notification: TerminalNotification): Promise<void> {
    if (!this.mirror) throw new Error('Mirror not initialized');
    terminalNotificationSchema.parse(notification);
    const current = await this.repo.getDocMeta(this.roomId);
    if (!current || isLoroRepoDocDeleted(current)) return;
    this.mirror.setState((prev) => ({
      ...prev,
      notification: {
        ...notification,
        presentation: notification.presentation
          ? {
              kind: notification.presentation.kind,
              conversationTitle: notification.presentation.conversationTitle,
              scheduleName: notification.presentation.scheduleName,
              projectName: notification.presentation.projectName,
              pullRequestNumber: notification.presentation.pullRequestNumber,
              replyPreview: notification.presentation.replyPreview,
            }
          : undefined,
      },
    }));
    // Commit the control document before exposing its activation index. This is
    // best effort across independently synced documents, not a delivery barrier.
    this.handle?.doc.commit();
    await this.repo.upsertDocMeta(this.roomId, { notificationId: notification.id });
  }

  async getPreviewState(): Promise<SessionPreviewDocState | undefined> {
    if (!this.mirror) {
      return undefined;
    }
    return this.mirror.getState().preview as SessionPreviewDocState | undefined;
  }

  async setPreviewState(preview: SessionPreviewDocState): Promise<void> {
    if (!this.mirror) {
      throw new Error('Mirror not initialized');
    }
    this.mirror.setState((prev) => ({
      ...prev,
      preview,
    }));
  }

  async getExternalHistoryCursor(): Promise<SessionExternalHistoryCursorDocState | undefined> {
    if (!this.mirror) {
      return undefined;
    }
    return this.mirror.getState().externalHistoryCursor as
      | SessionExternalHistoryCursorDocState
      | undefined;
  }

  async setExternalHistoryCursor(cursor: SessionExternalHistoryCursorDocState): Promise<void> {
    if (!this.mirror) {
      throw new Error('Mirror not initialized');
    }
    this.mirror.setState((prev) => ({
      ...prev,
      externalHistoryCursor: cursor,
    }));
  }

  /**
   * Get the plan from the latest assistant entry in history.
   * Plan is now stored per-turn on each history entry, not at the root level.
   */
  async getPlan(): Promise<SessionPlanEntry[]> {
    const history = this.sessionBackendInstance?.history ?? this.sessionData.history;
    const entry = await readLatestTurn(history, 'assistant');
    if (!entry) {
      return [];
    }
    return (entry.plan ?? []) as SessionPlanEntry[];
  }

  /**
   * Append a user turn and publish its dispatch pointer as ONE operation.
   *
   * Both writes are a single fact — "this turn is waiting to run" — split across
   * two documents, because the pointer lives in workspace meta (the activation
   * index startup scans) and so cannot be derived from history. Pairing them by
   * convention leaves every producer one forgotten line from a turn that runs
   * without advancing `latestUserMsgId`; see `../../session/AGENTS.md` for what
   * that costs. History is written first so the content lands before the pointer
   * that advertises it, and `lastMissingHistoryUserMsgId` is left alone: clearing
   * it belongs to producers that first supersede the acknowledged entry.
   */
  async appendUserTurn(entry: SessionHistoryInput): Promise<void> {
    if (entry.role !== 'user') {
      throw new Error(
        `appendUserTurn requires a user entry, received role "${entry.role}" for ${entry.id}`
      );
    }
    if (this.sessionBackendInstance?.kind === 'roost') {
      await this.sessionBackendInstance.appendUserTurn(entry);
      return;
    }
    // Queue promotion is a dispatch producer: append through the domain command
    // (which validates before writing), then publish the activation pointer.
    await this.sessionData.commands.appendTurn(entry as unknown as SessionTurn);
    await this.publishUserTurnActivation(entry.id);
  }

  async publishUserTurnActivation(userTurnId: string): Promise<void> {
    await this.repo.upsertDocMeta(this.roomId, {
      latestUserMsgId: userTurnId,
    } satisfies Partial<SessionMeta>);
  }

  /** Return stable persisted ordering metadata for one assistant turn. */
  getAssistantHistoryEntryTurnStorageMetadata(
    turnId: string
  ): { readonly capturedAtMs: number; readonly orderKey: string } | undefined {
    if (!this.handle) {
      throw new Error('SessionDocument not initialized');
    }

    const historyList = this.handle.doc.getList('history') as LoroList<LoroMap>;
    for (let index = historyList.length - 1; index >= 0; index -= 1) {
      const entry = historyList.get(index) as LoroMap | undefined;
      if (!entry || entry.get('role') !== 'assistant' || entry.get('id') !== turnId) continue;
      const userTurnId = entry.get('userTurnId');
      let timestamp = entry.get('timestamp');
      if (typeof userTurnId === 'string') {
        for (let userIndex = index - 1; userIndex >= 0; userIndex -= 1) {
          const userEntry = historyList.get(userIndex) as LoroMap | undefined;
          if (userEntry?.get('role') !== 'user' || userEntry.get('id') !== userTurnId) continue;
          timestamp = userEntry.get('timestamp');
          break;
        }
      }
      if (typeof timestamp !== 'string') return undefined;
      const capturedAtMs = Date.parse(timestamp);
      if (!Number.isSafeInteger(capturedAtMs) || capturedAtMs < 0) return undefined;
      return {
        capturedAtMs,
        orderKey: `${capturedAtMs.toString().padStart(16, '0')}:${this.sessionId}:${index
          .toString()
          .padStart(10, '0')}:${turnId}`,
      };
    }
    return undefined;
  }

  /**
   * Set the plan on the latest assistant entry in history.
   * Plan is now stored per-turn on each history entry, not at the root level.
   */
  async setPlan(entries: SessionPlanEntry[]) {
    if (!this.mirror) {
      throw new Error('Mirror not initialized');
    }
    if (this.sessionBackendInstance?.kind === 'roost') {
      await this.sessionBackendInstance.setPlan(entries);
      return;
    }
    const id = this.shallowLatestTurnId('assistant');
    if (!id) return;
    await this.agentWrites.setTurnField(id, 'plan', setFieldTo(entries));
  }

  async getMessageQueue(): Promise<MessageQueueItem[]> {
    if (!this.mirror) {
      return [];
    }
    return (this.mirror.getState().mq ?? []) as MessageQueueItem[];
  }

  // A legacy copy can sync after a versioned claim, even before history.
  // Keep the copy visible without dispatching or retiring it on host rollback.
  private reservedQueueInput(item: MessageQueueItem, meta?: SessionMeta): boolean {
    const id = item.userTurnId?.trim() || `queued-${item.$cid}`;
    return this.hasOwnedInput(id, meta);
  }

  hasOwnedInput(id: string, meta?: SessionMeta): boolean {
    if (hasOwnedInputMarker(meta, id)) return true;
    const original = id.startsWith('queue-resend:') ? id.slice('queue-resend:'.length) : id;
    return this.handle?.doc.getMap('inputQueueHeads').get(original) !== undefined;
  }

  async peekReadyMessageQueue(): Promise<MessageQueueItem | null> {
    if (!this.mirror) {
      return null;
    }

    if (!this.mirror.getState().mq?.length) return null;
    const meta = await this.getMetaState();
    if (!this.mirror || this.isDestroyed) return null;
    const queue = (this.mirror.getState().mq ?? []) as MessageQueueItem[];
    const first = queue.find((item) => !item.paused && !this.reservedQueueInput(item, meta));
    if (first?.isEditing) {
      // The editing client may never get a chance to clear `isEditing` (hard close,
      // crash, killed tab). Treat `editingStartedAt` as a lease; once it expires we
      // dispatch the message anyway so the queue can't get stuck forever. A missing
      // `editingStartedAt` (e.g. items written by older clients) is treated as expired.
      const startedAt = first.editingStartedAt ?? 0;
      const editingAge = getServerNow() - startedAt;
      if (editingAge < EDITING_LEASE_MS) {
        return null;
      }
    }

    return first ?? null;
  }

  async pauseMessageQueueItems(cids: readonly string[]): Promise<void> {
    if (!this.mirror) throw new Error('SessionDocument not initialized');
    const targets = new Set(cids);
    this.mirror.setState((prev) => {
      for (const item of (prev.mq ?? []) as MessageQueueItem[]) {
        if (targets.has(item.$cid)) item.paused = true;
      }
      return prev;
    });
  }

  async popMessageQueue(): Promise<MessageQueueItem | null> {
    const first = await this.peekReadyMessageQueue();
    if (!first) return null;
    await this.removeMessageQueueItem(first.$cid, first);
    return first;
  }

  async pushMessageQueue(item: MessageQueueItemInput): Promise<void> {
    if (!this.mirror) {
      throw new Error('SessionDocument not initialized');
    }

    this.mirror.setState((prev) => {
      const mq = (prev.mq ?? []) as MessageQueueItem[];
      const operationId =
        item.operationId ??
        (typeof item.userTurnId === 'string' && item.userTurnId.trim().length > 0
          ? `queue:${item.userTurnId.trim()}`
          : undefined);
      const prior = operationId
        ? mq.find((queued) => queued.operationId === operationId)
        : undefined;
      if (prior) {
        if (
          prior.userTurnId !== item.userTurnId ||
          prior.userId !== item.userId ||
          prior.task !== item.task ||
          !isDeepStrictEqual(prior.acpSessionConfig, item.acpSessionConfig) ||
          !isDeepStrictEqual(prior.project, item.project) ||
          !isDeepStrictEqual(prior.author, item.author)
        )
          throw new Error('Queue operation identity conflict');
        return prev;
      }
      // @ts-ignore - mq is read-only in type but writable at runtime
      prev.mq = [...mq, { ...item, ...(operationId ? { operationId } : {}) }];
      return prev;
    });
  }

  /** Wake an idle dispatch watcher with causal proof of the current message queue frontiers. */
  async signalMessageQueue(): Promise<void> {
    if (!this.handle) {
      throw new Error('SESSION_QUEUE_DOCUMENT_UNAVAILABLE');
    }
    const frontiers = this.handle.doc.frontiers();
    const meta = await getAliveDocMeta<SessionMeta>(this.repo, this.roomId);
    const updatedAt = Math.max(
      getServerNow(),
      (meta?.messageQueueUpdatedAt ?? 0) + 1,
      (meta?.messageQueueCheckedAt ?? 0) + 1
    );
    await this.repo.upsertDocMeta(this.roomId, {
      messageQueueUpdatedAt: updatedAt,
      messageQueueUpdateVersion: { updatedAt, frontiers },
    });
    await this.repo.flush();
  }

  /** Promote only the locator, against current queue state; never replace a stale row. */
  async promoteLocalImageReferences(
    image: import('@lody/shared').SessionImagePayload
  ): Promise<void> {
    if (!this.mirror) throw new Error('SessionDocument not initialized');
    this.mirror.setState((prev) => {
      for (const item of (prev.mq ?? []) as MessageQueueItem[]) {
        const blocks = item.acpSessionConfig?.inputBlocks;
        if (!Array.isArray(blocks)) continue;
        for (const block of blocks) {
          if (!block || typeof block !== 'object') continue;
          if (
            block.type === 'image' &&
            block.transport === 'local' &&
            block.localImageId === image.localImageId &&
            block.machineId === image.machineId &&
            block.storageSessionId === image.storageSessionId
          )
            Object.assign(block, image);
        }
      }
      return prev;
    });
  }

  /** Match the live row and delete it in one control-document mutation. */
  withdrawUserDraft(input: {
    queueItemId: string;
    userTurnId: string;
    userId: string;
  }): 'withdrawn' | 'not_owner' | 'not_found' {
    if (!this.mirror) throw new Error('SessionDocument not initialized');
    let outcome: 'withdrawn' | 'not_owner' | 'not_found' = 'not_found';
    this.mirror.setState((draft) => {
      const queue = draft.mq;
      if (!queue) return;
      const index = queue.findIndex((item) => item.$cid === input.queueItemId);
      const item = queue[index];
      if (!item || item.userTurnId !== input.userTurnId) return;
      const author = readMessageAuthor(item.author);
      if (
        item.userId !== input.userId ||
        (item.author !== undefined && (author?.kind !== 'human' || author.userId !== input.userId))
      ) {
        outcome = 'not_owner';
        return;
      }
      queue.splice(index, 1);
      outcome = 'withdrawn';
    });
    return outcome;
  }

  async removeMessageQueueItem(cid: string, expected?: MessageQueueItem): Promise<void> {
    const meta = expected && (await this.getMetaState());
    if (!this.mirror || this.isDestroyed) {
      throw new Error('SessionDocument not initialized');
    }

    this.mirror.setState((prev) => {
      const mq = (prev.mq ?? []) as MessageQueueItem[];
      const current = expected && mq.find((item) => item.$cid === cid);
      if (
        current &&
        (this.reservedQueueInput(current, meta) ||
          current.isEditing !== expected.isEditing ||
          current.editingStartedAt !== expected.editingStartedAt ||
          queueSourceFingerprint(current) !== queueSourceFingerprint(expected))
      ) {
        throw new Error('Queue promotion revision changed');
      }
      // @ts-ignore - mq is read-only in type but writable at runtime
      prev.mq = mq.filter((item: MessageQueueItem) => item.$cid !== cid);
      return prev;
    });
  }

  /**
   * Replace the fields of the message-queue item identified by `$cid`. The
   * caller supplies the fully-resolved next field set (the renderer resolves its
   * updater function to a concrete value before sending the intent), so this is a
   * full replacement of the item's non-`$cid` fields — matching the single-author
   * write-intent contract (`session-mq-update`).
   */
  async updateMessageQueueItem(cid: string, patch: Partial<MessageQueueItem>): Promise<void> {
    if (!this.mirror) {
      throw new Error('SessionDocument not initialized');
    }
    this.mirror.setState((prev) => {
      const mq = (prev.mq ?? []) as MessageQueueItem[];
      // @ts-ignore - mq is read-only in type but writable at runtime
      prev.mq = mq.map((item: MessageQueueItem) =>
        item.$cid === cid ? ({ ...item, ...patch, $cid: item.$cid } as MessageQueueItem) : item
      );
      return prev;
    });
  }

  /**
   * Reorder the message queue to the given `$cid` order. `orderedCids` is the full
   * resulting order from the renderer (`session-mq-reorder`); items whose `$cid`
   * is absent from the list are dropped to the end in their existing relative
   * order (defensive — the renderer always sends the complete set).
   */
  async reorderMessageQueue(orderedCids: readonly string[]): Promise<void> {
    if (!this.mirror) {
      throw new Error('SessionDocument not initialized');
    }
    this.mirror.setState((prev) => {
      const mq = (prev.mq ?? []) as MessageQueueItem[];
      const byCid = new Map(mq.map((item) => [item.$cid, item] as const));
      const ordered: MessageQueueItem[] = [];
      for (const cid of orderedCids) {
        const item = byCid.get(cid);
        if (item) {
          ordered.push(item);
          byCid.delete(cid);
        }
      }
      for (const item of mq) {
        if (item.$cid !== undefined && byCid.has(item.$cid)) {
          ordered.push(item);
        }
      }
      // @ts-ignore - mq is read-only in type but writable at runtime
      prev.mq = ordered;
      return prev;
    });
  }

  async destroy(options: { preserveStatus?: boolean } = {}) {
    if (!this.mirror) {
      return;
    }

    await this.modelSummary?.flush();
    this.destroyed = true;
    this.resolveDocRoomJoin?.();
    this.resolveDocRoomJoin = null;
    await disposeSessionBackend(this);
    this.sessionBackendInstance = null;

    this.modelSummary?.dispose();
    this.modelSummary = null;

    this.historyAutoReadHandle?.dispose();
    this.historyAutoReadHandle = null;

    const status = await this.getStatus();
    if (
      !options.preserveStatus &&
      (status?.type === 'running' ||
        status?.type === 'requestPermission' ||
        status?.type === 'initializing')
    ) {
      await this.setStatus(SessionStatusFactory.idle());
    }
    // Release the repo room BEFORE evicting the doc. loro-repo binds the
    // `LoroDoc` instance into a room's transport attachment once, at attach
    // time, and `unloadDoc` does not detach rooms — so unloading first leaves
    // every still-attached transport (the cloud one included) syncing the
    // orphan. Rooms are ref-counted, so if any other holder keeps this room
    // open that binding never re-attaches and is stranded permanently.
    // Nothing is lost by releasing first: `setStatus` above writes through
    // `repo.upsertDocMeta`, i.e. the meta room, not this doc's room.
    this.docSub?.unsubscribe();
    this.docSub = null;
    this.docBinding = null;
    await this.unloadDocRoom(this.roomId);
    this.detachDocRoomStatusListener?.();
    this.detachDocRoomStatusListener = null;
    this.docRoomStatusListeners.clear();
    // Invalidate outstanding stored-history snapshot handles: their source is
    // this store, which is going away. Subsequent use reports `source_closed`.
    this.sessionDataInstance?.dispose();
    this.mirror?.dispose();
    this.mirror = null;
    this.handle = null;
  }

  async persistScopedWrites(
    scope: 'meta' | 'doc' | 'all' = 'all',
    signal?: AbortSignal
  ): Promise<void> {
    if (signal?.aborted) {
      return;
    }
    if (scope !== 'meta') {
      if (!this.handle) {
        throw new Error('SessionDocument not initialized');
      }
      await withSlowOperationWarning(
        this.repo.persistDocNow(this.roomId, this.handle.doc),
        this.logger,
        `repo.persistDocNow(${this.roomId})`,
        this.sessionId
      );
      if (signal?.aborted) {
        return;
      }
    }
    if (scope !== 'doc') {
      await withSlowOperationWarning(
        this.repo.persistMetaNow(),
        this.logger,
        `repo.persistMetaNow(${this.roomId})`,
        this.sessionId
      );
    }
  }

  async flushLocalWrites(): Promise<void> {
    await this.repo.flush();
  }
}

const getAliveDocMeta = async <Meta>(repo: LoroRepo, roomId: string): Promise<Meta | undefined> => {
  const meta = await repo.getDocMeta(roomId);
  if (!meta || isLoroRepoDocDeleted(meta)) return undefined;
  return meta.meta as Meta | undefined;
};

type MachineMetaPatch = Partial<MachineMeta> & Pick<MachineMeta, 'id'>;

export type AcpCapabilityWriteOptions = {
  signal?: AbortSignal;
  sessionTitle?: boolean;
  /** Runtime advertised standard ACP `sessionCapabilities.systemPrompt`. */
  systemPrompt?: boolean;
  rateLimits?: LodyRateLimitsCapability;
  /**
   * Every model's controls from the adapter's `_meta.lody.modelCapabilities`,
   * stored in the config's own `acpModelCapability` row. Absent means this
   * response carried no declaration; the stored row is then left untouched.
   */
  modelCapabilities?: Record<string, AcpModelControls>;
  /**
   * Each model's own option list, read by a refresh that switched the probe
   * session to every model. Stored one row per model beside the snapshot.
   */
  modelConfigOptions?: Record<string, AcpConfigOptionSummary[]>;
  /**
   * Sign-in methods the probe read from the agent's `initialize` response.
   * Absent means this probe did not ask (a built-in provider with its own
   * login command); an empty array records that the agent advertises none, so
   * the reader stops waiting for a list that will never arrive.
   */
  authMethods?: AcpAuthMethodSummary[];
  /**
   * Explicit probe refresh: allow updated default `currentValue`s (for example
   * after Provider `sessionDefaults` changed, or when replacing a row first
   * seeded by a live session) even when the option structure is unchanged.
   */
  refreshConfigOptionDefaults?: boolean;
};

const serializeAcpCapabilityWithoutFetchTime = (entry: AcpCapabilityCacheEntry): string =>
  JSON.stringify({
    cliType: entry.cliType,
    agentType: entry.agentType,
    cacheVersion: entry.cacheVersion,
    provenance: entry.provenance,
    sourceVersion: entry.sourceVersion,
    modes: entry.modes,
    models: entry.models,
    configOptions: entry.configOptions,
    modelReasoningEfforts: entry.modelReasoningEfforts,
    availableCommands: entry.availableCommands,
    authMethods: entry.authMethods,
    sessionFork: entry.sessionFork,
    acknowledgedSteer: entry.acknowledgedSteer,
    goalActions: entry.goalActions,
    sessionTitle: entry.sessionTitle,
    systemPrompt: entry.systemPrompt,
    rateLimits: entry.rateLimits,
    sessionForkWorktree: entry.sessionForkWorktree,
  });

export class MachineDocument implements LoroDocument<{}, MachineMeta> {
  roomId: string;
  handle: RepoDocHandle | null = null;
  private rateLimitsUpdateQueue: Promise<void> = Promise.resolve();

  constructor(
    private repo: LoroRepo,
    private workspaceId: WorkspaceId,
    private machineId: MachineId,
    private markMachineFlockDirty?: (reason: string) => void
  ) {
    this.roomId = getMachineRoomId(this.machineId);
  }

  async setMetaState(meta: MachineMetaPatch) {
    await this.upsertMeta(meta);
  }

  private async upsertMeta(meta: MachineMetaPatch): Promise<void> {
    await this.repo.upsertDocMeta(this.roomId, meta as Parameters<LoroRepo['upsertDocMeta']>[1]);
  }

  async init() {
    // Machine online/offline state is tracked through heartbeat timestamps.
  }

  async destroy() {
    // No cleanup needed
  }

  async getMetaState(): Promise<MachineMeta | undefined> {
    return await getAliveDocMeta<MachineMeta>(this.repo, this.roomId);
  }

  async getDocState() {
    return undefined;
  }

  private openMachineFlockDoc() {
    return this.repo.openFlockDoc(getMachineFlockDocId(this.workspaceId, this.machineId));
  }

  private openAgentRows() {
    return openMachineAgentRows(this.repo, this.workspaceId, this.machineId);
  }

  private enqueueRateLimitsUpdate<T>(operation: () => Promise<T>): Promise<T> {
    const current = this.rateLimitsUpdateQueue.then(() => operation());
    this.rateLimitsUpdateQueue = current.then(
      () => undefined,
      () => undefined
    );
    return current;
  }

  async updateRateLimits(
    agentConfigId: AgentConfigId | undefined,
    cliType: string,
    limits: RateLimit | readonly RateLimit[],
    shouldWrite: () => boolean = () => true,
    expectedConfig?: AgentConfigMeta,
    options?: { readonly sync?: 'background' | 'none' }
  ): Promise<boolean> {
    if (!agentConfigId && !isBuiltinAgentType(cliType)) return false;
    const batch = Array.isArray(limits) ? limits : [limits];
    if (batch.length === 0) return false;
    return this.enqueueRateLimitsUpdate(async () => {
      const handle = await this.openMachineFlockDoc();
      if (!shouldWrite()) return false;
      if (expectedConfig) {
        const current = getMachineFlockAgentConfigs(
          readMachineFlockRowsFromFlock((await this.openAgentRows()).flock, {
            families: ['agentConfig'],
          })
        )[expectedConfig.id];
        if (!current || JSON.stringify(current) !== JSON.stringify(expectedConfig)) return false;
      }
      let changed = false;
      for (const limit of batch) {
        const limitId = ((limit as { limitId?: string }).limitId ?? cliType).trim() || cliType;
        if (
          writeMachineFlockRowToFlock(handle.flock, {
            key: agentConfigId
              ? machineFlockKeys.rateLimit(agentConfigId, cliType, limitId)
              : machineFlockKeys.legacyRateLimit(cliType as CliType, limitId),
            value: limit,
          })
        ) {
          changed = true;
        }
      }
      if (changed) {
        await this.repo.flush();
        if (options?.sync !== 'none') {
          if (this.markMachineFlockDirty) {
            this.markMachineFlockDirty('rate-limit-update');
          } else {
            await handle.syncOnce().catch(() => undefined);
          }
        }
      }
      return changed;
    });
  }

  async clearRateLimits(
    agentConfigId: AgentConfigId,
    options?: { readonly sync?: 'background' | 'none' }
  ): Promise<boolean> {
    return this.enqueueRateLimitsUpdate(async () => {
      const handle = await this.openMachineFlockDoc();
      const changed = clearProviderRateLimitsFromFlock(handle.flock, agentConfigId, getServerNow());
      if (changed) {
        await this.repo.flush();
        if (options?.sync !== 'none') {
          if (this.markMachineFlockDirty) {
            this.markMachineFlockDirty('rate-limit-clear');
          } else {
            await handle.syncOnce().catch(() => undefined);
          }
        }
      }
      return changed;
    });
  }

  async updateAcpCapabilities(
    configId: AgentConfigId,
    cliType: AgentConfigCliType,
    agentType: string,
    modes: AcpModeSummary[],
    models: AcpModelSummary[],
    configOptions: AcpConfigOptionSummary[] | undefined,
    availableCommands: AcpCommandSummary[] | undefined,
    sessionFork: boolean,
    sourceVersion: string,
    modelReasoningEfforts?: Record<string, string[]>,
    acknowledgedSteer = false,
    goalActions?: SessionGoalAction[],
    options: AcpCapabilityWriteOptions = {}
  ): Promise<AcpCapabilityCacheEntry> {
    options.signal?.throwIfAborted();
    const normalizedModes = modes.map((mode) => ({
      id: mode.id,
      name: mode.name,
      description: mode.description ?? undefined,
    }));
    const normalizedModels = models.map((model) => ({
      modelId: model.modelId,
      name: model.name ?? model.modelId,
      description: model.description ?? undefined,
    }));
    const entry: AcpCapabilityCacheEntry = {
      cliType,
      agentType,
      cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
      provenance: 'runtime',
      sourceVersion,
      modes: normalizedModes,
      models: normalizedModels,
      configOptions: configOptions?.length ? configOptions : undefined,
      availableCommands,
      authMethods: options.authMethods,
      sessionFork,
      acknowledgedSteer,
      goalActions: goalActions?.length ? goalActions : undefined,
      sessionTitle: options.sessionTitle,
      systemPrompt: options.systemPrompt,
      rateLimits: options.rateLimits,
      sessionForkWorktree: sessionFork,
      modelReasoningEfforts:
        modelReasoningEfforts && Object.keys(modelReasoningEfforts).length > 0
          ? modelReasoningEfforts
          : undefined,
      fetchedAt: getServerNow(),
    };
    const handle = await this.openAgentRows();
    options.signal?.throwIfAborted();
    const capabilityKey = getAcpCapabilityCacheKey(configId);
    // Reads the stored row alone, without per-model controls, so the
    // comparison below sees exactly what was written.
    const existing = getMachineFlockAcpCapabilities(
      readMachineFlockRowsFromFlock(handle.flock, { families: ['acpCapability'] })
    )[capabilityKey];
    // An empty or model-less degraded catalog from the same launch is a failed read
    // (network blip, auth lag), not the agent's real catalog. Keep the usable entry
    // and write nothing.
    if (
      existing?.sourceVersion === sourceVersion &&
      classifyAcpCapabilityRegression(entry, existing) !== null
    ) {
      return existing;
    }
    // A caller that did not ask the agent — session-created capability updates —
    // must not erase methods an earlier probe recorded for the same launch.
    if (
      options.authMethods === undefined &&
      existing?.authMethods !== undefined &&
      existing.sourceVersion === entry.sourceVersion
    ) {
      entry.authMethods = existing.authMethods;
    }
    // Only probes replace the preview. Omission preserves the latest same-runtime
    // probe, read beside the write so concurrent session starts cannot roll it back.
    if (availableCommands === undefined && existing?.sourceVersion === sourceVersion) {
      entry.availableCommands = getReadableAcpCapabilityCacheEntry(existing)?.availableCommands;
    }
    // The per-model row holds no timestamp, so an unchanged declaration is
    // skipped by the row comparison and costs no write or sync.
    const modelCapabilitiesChanged =
      options.modelCapabilities !== undefined &&
      writeMachineFlockRowToFlock(handle.flock, {
        key: machineFlockKeys.acpModelCapability(configId),
        value: { version: 1, sourceVersion, models: options.modelCapabilities },
      });
    // The snapshot is also its own model's answer; keep it beside the other
    // models' answers so a later snapshot of another model does not lose it.
    const modelAnswers: Record<string, AcpConfigOptionSummary[]> = {
      ...options.modelConfigOptions,
    };
    const snapshotModelId = getAcpConfigOptionsModelId(entry.configOptions);
    if (snapshotModelId && entry.configOptions) modelAnswers[snapshotModelId] = entry.configOptions;
    const modelAnswersChanged = writeAcpModelConfigOptionsToFlock(
      handle.flock,
      configId,
      sourceVersion,
      modelAnswers
    );
    // Keep the probe/default selection when a created live session updates the
    // capability row and only the session's model, mode or effort changed.
    // Explicit probes (`refreshConfigOptionDefaults: true`) remain authoritative
    // so updated Provider `sessionDefaults` or a clean probe after a
    // session-seeded row refreshes `currentValue`.
    if (
      !options.refreshConfigOptionDefaults &&
      existing?.sourceVersion === sourceVersion &&
      existing.configOptions &&
      entry.configOptions &&
      getAcpConfigOptionStructureKey(existing.configOptions) ===
        getAcpConfigOptionStructureKey(entry.configOptions)
    ) {
      entry.configOptions = existing.configOptions;
    }
    const capabilityUnchanged =
      existing &&
      serializeAcpCapabilityWithoutFetchTime(existing) ===
        serializeAcpCapabilityWithoutFetchTime(entry) &&
      // Unchanged content is still rewritten once it is old enough: the refresh
      // cache trusts `fetchedAt`, and an entry never renewed would expire once
      // and then miss on every later request, re-probing forever.
      !shouldRenewAcpCapabilityFetchTime(existing, entry.fetchedAt);
    options.signal?.throwIfAborted();
    const changed =
      !capabilityUnchanged &&
      writeMachineFlockRowToFlock(handle.flock, {
        key: machineFlockKeys.acpCapability(configId),
        value: entry,
      });
    if (changed || modelCapabilitiesChanged || modelAnswersChanged) {
      await this.repo.flush();
      if (this.markMachineFlockDirty) {
        this.markMachineFlockDirty('acp-capability-update');
      } else {
        await handle.syncOnce().catch(() => undefined);
      }
    }
    return (capabilityUnchanged ? existing : undefined) ?? entry;
  }

  /**
   * Records the sign-in methods an agent advertised, even when it then required
   * authentication. A probe that stops at authentication never reaches the capability
   * write, so without this the stored list keeps whatever an earlier probe wrote and a
   * newly defined Provider never becomes a visible sign-in method.
   */
  async updateAcpAuthMethods(
    configId: AgentConfigId,
    authMethods: NonNullable<AcpCapabilityCacheEntry['authMethods']>
  ): Promise<void> {
    const handle = await this.openAgentRows();
    const key = getAcpCapabilityCacheKey(configId);
    const existing = getMachineFlockAcpCapabilities(
      readMachineFlockRowsFromFlock(handle.flock, { families: ['acpCapability'] })
    )[key];
    // No row yet means no probe has described this Provider: the panel discovers it.
    if (!existing) return;
    if (JSON.stringify(existing.authMethods) === JSON.stringify(authMethods)) return;
    const changed = writeMachineFlockRowToFlock(handle.flock, {
      key: machineFlockKeys.acpCapability(configId),
      // Every other field stays the earlier probe's; this call only knows the methods.
      value: { ...existing, authMethods },
    });
    if (!changed) return;
    await this.repo.flush();
    if (this.markMachineFlockDirty) {
      this.markMachineFlockDirty('acp-capability-update');
    } else {
      await handle.syncOnce().catch(() => undefined);
    }
  }

  /**
   * Passively records a model's live `configOptions` snapshot observed during an
   * active session (model switch or `config_option_update`). Skips when no matching
   * runtime capability row exists yet or when the stored per-model options are unchanged.
   */
  async recordObservedAcpModelConfigOptions(
    configId: AgentConfigId,
    sourceVersion: string,
    configOptions: AcpConfigOptionSummary[]
  ): Promise<boolean> {
    const modelId = getAcpConfigOptionsModelId(configOptions);
    if (!modelId || !sourceVersion || hasEmptyModelSelectOption(configOptions)) return false;
    const handle = await this.openAgentRows();
    const existing = getMachineFlockAcpCapabilities(
      readMachineFlockRowsFromFlock(handle.flock, { families: ['acpCapability'] })
    )[getAcpCapabilityCacheKey(configId)];
    if (!existing || existing.sourceVersion !== sourceVersion) return false;
    const changed = writeAcpModelConfigOptionsToFlock(handle.flock, configId, sourceVersion, {
      [modelId]: configOptions,
    });
    if (!changed) return false;
    await this.repo.flush();
    if (this.markMachineFlockDirty) {
      this.markMachineFlockDirty('acp-capability-update');
    } else {
      await handle.syncOnce().catch(() => undefined);
    }
    return true;
  }

  async getAcpCapabilities(configId: AgentConfigId): Promise<AcpCapabilityCacheEntry | undefined> {
    const key = getAcpCapabilityCacheKey(configId);
    const handle = await this.openAgentRows();
    const flockCapabilities = getMachineFlockAcpCapabilities(
      readMachineFlockRowsFromFlock(handle.flock, { families: ['acpCapability'] })
    );
    return flockCapabilities[key];
  }

  /** Publishes this machine owner's credential-free MCP observation; see `mcp-readiness.ts`. */
  async writeMcpReadiness(
    mcpServerId: McpServerId,
    readiness: McpMachineReadiness
  ): Promise<boolean> {
    return await this.publishFlockRows(
      (flock, now) => writeMcpReadinessToFlock(flock, mcpServerId, readiness, now),
      'mcp-readiness'
    );
  }

  /**
   * Publishes one read of this machine's Sorbet store to its Flock, so a client
   * that cannot ask the machine — a browser in a plaintext workspace — can still
   * draw its Providers. The rows are a mirror of Sorbet's own store, never a
   * source of truth, and a write here is only reached from a daemon-side read.
   * Returns whether any row changed.
   */
  async writeSorbetStoreMirror(mirror: SorbetStoreMirror): Promise<boolean> {
    return await this.publishFlockRows(
      (flock, now) => writeSorbetStoreMirrorToFlock(flock, mirror, now),
      'sorbet-store-mirror'
    );
  }

  /** One daemon-side write to this machine's Flock: write, persist, then sync. */
  private async publishFlockRows(
    write: (flock: MachineFlockWritableFlock, now: number) => boolean,
    reason: string
  ): Promise<boolean> {
    const handle = await this.openMachineFlockDoc();
    if (!write(handle.flock, getServerNow())) return false;
    await this.repo.flush();
    if (this.markMachineFlockDirty) this.markMachineFlockDirty(reason);
    else await handle.syncOnce().catch(() => undefined);
    return true;
  }
}
