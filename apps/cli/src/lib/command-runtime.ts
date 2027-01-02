import { cliStreamsHost } from '@/utils/streams-attribution';
import { createHash } from 'node:crypto';
import { closeLoginShellApplicationLegacy } from '@/agent/login-shell-env';
import { SYNC_CONFIRMATION_TIMEOUT_MS } from '@/lib/loro/timeout-utils';
import {
  ACP_CAPABILITIES_REFRESH_CLIENT_BACKSTOP_MS,
  PROVIDER_RATE_LIMITS_REFRESH_CLIENT_BACKSTOP_MS,
  createLoroStreamsWebSocketAuth,
  createServerTimeFetcher,
  getLoroStreamsShardUrls,
  LORO_STREAMS_BUCKET_ID,
  loroStreamsWebSocketOptions,
  LocalMachineRpcRequestSchema,
  getServerNow,
  sessionHistoryWriteIntentDigest,
  getMachineRoomId,
  getSessionRoomId,
  isContainedSession,
  resolveNewSessionHistoryBackend,
  machineSupportsE2eeRoostStreams,
  machineSupportsSessionHistoryInspection,
  machineSupportsProtocolCapability,
  MACHINE_PROTOCOL_CAPABILITIES,
  type MachineMeta,
  getSessionIdFromRoomId,
  isLoroRepoDocDeleted,
  isSessionDocRoomId,
  isTimeSynced,
  syncTime,
  type LocalMachineRpcRequest,
  type LocalSessionControlRequest,
  type LocalSessionControlResponse,
  type LodyError,
  type MachineId,
  normalizeSessionTurnInputConfig,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { Data, Effect } from 'effect';
import {
  IpcConnectError,
  IpcProtocolError,
  IpcTimeoutError,
  makeLocalControlClientAuto,
  makeLocalProbeClientAuto,
  type LocalControlClientAutoOptions,
  type LocalIpcRequestOptions,
  type LocalProbeClientAutoOptions,
} from '@lody/shared/node/local-ipc';
import { AuthClient } from '@/lib/auth';
import { LoroDocumentManager } from '@/lib/loro/doc';
import { guardRemoteEncryptedNativeRoostServices } from '@/session/roost-native-repo-adapter';
import { createRoostSessionBackendFactory } from '@/session/roost-session-backend';
import { createRoostNodeSessionServices } from '@/session/roost-node-session';
import {
  createEncryptedRoostDirectWriteFactory,
  createRoostRemoteReadSessionServices,
} from '@/session/roost-remote-session';
import { createRoostRpcSessionServices } from '@/session/roost-rpc-session';
import {
  callEncryptedReadFeature,
  createLoroStreamsJsonStreamClient,
  DEFAULT_LORO_STREAMS_RPC_CONNECT_TIMEOUT_MS,
  isOwnerScopedEncryptedRpcMethod,
  LORO_STREAMS_RPC_RETENTION_SECONDS,
  LORO_STREAMS_RPC_VERSION,
  LoroStreamsMachineRpcClient,
  type LoroStreamsJsonStreamClient,
  type LoroStreamsRpcMethod,
} from '@lody/loro-streams-rpc';
import { resolveCliLoroStreamsWebSocketEnabled } from '@/platform/presence';
import { prepareCliStreamsGatewayBaseUrl } from '@/lib/loro/streams-access';
import { getCliHttpFetch } from '@/utils/http-transport';
import { listWorkspacesForToken, type WorkspaceSummary } from '@/lib/workspace';
import { LODY_AUTH_SITE_URL, LODY_AUTH_URL, LODY_SERVER_URL } from '@/utils/const';
import { initCliAnalytics } from '@/lib/analytics/posthog';
import { flushTelemetry } from '@/instrument';
import { getLogger, rootLogger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';
import { findWorkspacesBySelector, formatWorkspaceCandidate } from '@/lib/workspace-selector';
import { listAliveRoomIds } from '@/lib/loro/repo-existence';
import {
  createCloudBillingPort,
  createCloudE2eePort,
  createCloudStreamsTokenPort,
  createCloudSessionSharingPort,
  mintCliSessionHistoryReadProof,
} from '@/lib/cloud-cli-port';
import { getCliPlatformKind } from '@/lib/cli-platform';
import { detectRunningRustDaemon } from '@/lib/rust-daemon-detect';
import { isLocalOnlyWorkspaceId } from '@/lib/rust-local-session-ipc';
import type { CloudSessionSharingPort } from '@lody/platform';
import {
  getSessionHistoryRequester,
  getDaemonWorkspace,
  getSessionCommandEnvironment,
  resolveEncryptedMachineRpc,
  runWithEncryptedCommandAccess,
  runWithEncryptedCommandManager,
  type EncryptedCommandAccess,
} from './session-command-environment';
import { assertRetainedE2eeModeAllowsOpen } from './e2ee/retained-binding';
import { makeWorkspaceCommandManagers } from './workspace-command-manager';
import {
  makeLocalWorkspaceCatalog,
  type LocalWorkspaceCatalogService,
} from './local-workspace-catalog';
import { readDefaultWorkspaceId } from './default-workspace-config';
import {
  AppServerUpgradeRequiredError,
  detectAppServerUpgradeWhenLegacyMissing,
} from './app-server-discovery';
import {
  AppServerRpcError,
  AppServerTransportError,
  resolveAppServerRoute,
  withAppServerPipeClient,
} from './app-server-pipe-client';

export function getCommandSessionSharingPort(): CloudSessionSharingPort | null {
  if (getCliPlatformKind() !== 'cloud') return null;
  const auth = getAuthContextOrThrow('mcp-sharing');
  if (!LODY_AUTH_URL) throw new Error('Cloud sharing is not configured');
  return createCloudSessionSharingPort({ token: auth.token, authBaseUrl: LODY_AUTH_URL });
}

export { getAliveDocMeta, hasAliveDoc, listAliveRoomIds } from '@/lib/loro/repo-existence';

const DEFAULT_LOCAL_CONTROL_TIMEOUT_MS = 30_000;
const LOCAL_CONTROL_BINARY_INSTALL_TIMEOUT_MS = 300_000;
const DAEMON_HEALTH_PROBE_TIMEOUT_MS = 2_000;
export const DAEMON_NOT_RUNNING_MESSAGE =
  'Local CLI daemon is not running. Run `lody daemon start` first.';
export const DAEMON_BUSY_MESSAGE =
  'Local CLI daemon did not answer in time. It may be busy; retry the request and reuse the same operationId when present.';
export const WORKSPACE_SYNC_UNAVAILABLE_MESSAGE =
  'Workspace synchronization is temporarily unavailable. Retry the request and reuse the same operationId when present.';

export class WorkspaceSyncUnavailableError extends Data.TaggedError(
  'WorkspaceSyncUnavailableError'
)<{
  message: string;
  cause?: unknown;
}> {
  toLodyError(): LodyError {
    return {
      code: 'SYNC_UNAVAILABLE',
      message: WORKSPACE_SYNC_UNAVAILABLE_MESSAGE,
      retryable: true,
    };
  }
}

export class LocalDaemonAvailabilityError extends Data.TaggedError('LocalDaemonAvailabilityError')<{
  code: 'DAEMON_NOT_RUNNING' | 'DAEMON_BUSY' | 'DAEMON_PROTOCOL_ERROR';
  message: string;
  retryable: boolean;
  cause?: unknown;
}> {
  toLodyError(): LodyError {
    return { code: this.code, message: this.message, retryable: this.retryable };
  }
}

export function classifyLocalDaemonIpcError(
  error: IpcConnectError | IpcTimeoutError | IpcProtocolError
): LocalDaemonAvailabilityError {
  if (error instanceof IpcConnectError) {
    return new LocalDaemonAvailabilityError({
      code: 'DAEMON_NOT_RUNNING',
      message: DAEMON_NOT_RUNNING_MESSAGE,
      retryable: false,
      cause: error,
    });
  }
  if (error instanceof IpcTimeoutError) {
    return new LocalDaemonAvailabilityError({
      code: 'DAEMON_BUSY',
      message: DAEMON_BUSY_MESSAGE,
      retryable: true,
      cause: error,
    });
  }
  const retryable =
    error.status === 408 ||
    error.status === 429 ||
    (typeof error.status === 'number' && error.status >= 500);
  const safeErrorCode =
    typeof error.errorCode === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(error.errorCode)
      ? error.errorCode
      : undefined;
  const safeValidationMessage =
    error.errorCode === undefined &&
    typeof error.status === 'number' &&
    error.status >= 200 &&
    error.status < 300
      ? error.message
      : undefined;
  return new LocalDaemonAvailabilityError({
    code: retryable ? 'DAEMON_BUSY' : 'DAEMON_PROTOCOL_ERROR',
    message: retryable
      ? `Local CLI daemon is temporarily unavailable${
          typeof error.status === 'number' ? ` (HTTP ${error.status})` : ''
        }; retry the request and reuse the same operationId when present.`
      : safeErrorCode
        ? `Local CLI daemon request failed: ${safeErrorCode}`
        : (safeValidationMessage ??
          `Local CLI daemon request failed${
            typeof error.status === 'number' ? ` (HTTP ${error.status})` : ''
          }.`),
    retryable,
    cause: error,
  });
}

function mapAppServerErrorToDaemonAvailability(error: unknown): Error {
  if (error instanceof AppServerUpgradeRequiredError) {
    return error;
  }
  if (error instanceof AppServerRpcError) {
    const retryable =
      error.kind === 'BUSY' || error.kind === 'TIMEOUT' || error.kind === 'UNAVAILABLE';
    return new LocalDaemonAvailabilityError({
      code: retryable ? 'DAEMON_BUSY' : 'DAEMON_PROTOCOL_ERROR',
      message: error.message,
      retryable,
      cause: error,
    });
  }
  if (error instanceof AppServerTransportError) {
    if (error.code === 'CONNECT_FAILED') {
      return new LocalDaemonAvailabilityError({
        code: 'DAEMON_NOT_RUNNING',
        message: error.message,
        retryable: false,
        cause: error,
      });
    }
    const retryable = error.code === 'TIMEOUT' || error.code === 'DISCONNECTED';
    return new LocalDaemonAvailabilityError({
      code: retryable ? 'DAEMON_BUSY' : 'DAEMON_PROTOCOL_ERROR',
      message: error.message,
      retryable,
      cause: error,
    });
  }
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * One Machine RPC to this machine's own daemon, returning its unparsed result.
 * Routes through `lody-app-server` when explicitly configured or auto-detected without
 * legacy sockets; otherwise retains the legacy local control IPC path.
 */
export async function localMachineRpc(
  request: LocalMachineRpcRequest,
  options?: LocalIpcRequestOptions
): Promise<unknown> {
  const route = resolveAppServerRoute();
  if (route.active) {
    try {
      const response = await withAppServerPipeClient(
        {
          endpoint: route.discovery.parsedEndpoint.endpoint,
          requestTimeoutMs: options?.timeoutMs,
        },
        async (client) =>
          await client.machineRpc(
            {
              machineId: request.machineId,
              workspaceId: request.workspaceId,
              ...(request.ownerSessionId ? { sessionId: request.ownerSessionId } : {}),
              method: request.method,
              params: request.params,
            },
            { timeoutMs: options?.timeoutMs }
          )
      );
      if (!response.ok) {
        const message =
          response.data &&
          typeof response.data === 'object' &&
          'error' in response.data &&
          typeof response.data.error === 'string'
            ? response.data.error
            : typeof response.data === 'string'
              ? response.data
              : 'machine/rpc failed';
        throw new Error(message);
      }
      return response.data;
    } catch (error) {
      throw mapAppServerErrorToDaemonAvailability(error);
    }
  }

  const outcome = await Effect.runPromise(
    Effect.result(makeLocalControlClientAuto().machineRpc(request, options))
  );
  if (outcome._tag === 'Failure') {
    if (outcome.failure instanceof IpcConnectError) {
      const upgradeError = detectAppServerUpgradeWhenLegacyMissing();
      if (upgradeError) throw upgradeError;
    }
    throw classifyLocalDaemonIpcError(outcome.failure);
  }
  if (!outcome.success.ok) throw new Error(outcome.success.error);
  return outcome.success.result;
}

type LocalIpcDiscoveryOptions = Pick<
  LocalProbeClientAutoOptions & LocalControlClientAutoOptions,
  'runFilePath' | 'socketPath'
>;

export type CommonCommandOptions = {
  workspace?: string;
  json?: boolean;
  jsonl?: boolean;
  debug?: boolean;
  offline?: boolean;
};

export type AuthContext = {
  token: string;
  userId: string;
  userName: string;
  userEmail: string;
  machineId: MachineId;
  machineName: string;
};

export function printJson(value: unknown): void {
  console.log(JSON.stringify(value));
}

export function normalizeCliValue(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

function formatWorkspaceCandidates(workspaces: WorkspaceSummary[]): string {
  return workspaces.map(formatWorkspaceCandidate).join(', ');
}

export function selectWorkspaceSummary(
  workspaces: WorkspaceSummary[],
  selector?: string
): WorkspaceSummary {
  const normalizedSelector = normalizeCliValue(selector);
  if (normalizedSelector) {
    const matches = findWorkspacesBySelector(workspaces, normalizedSelector);
    if (matches.length === 0) {
      throw new Error(
        `Workspace not found: ${normalizedSelector}. Candidates: ${formatWorkspaceCandidates(workspaces)}`
      );
    }
    if (matches.length > 1) {
      throw new Error(
        `Workspace selector is ambiguous: ${normalizedSelector}. Matches: ${formatWorkspaceCandidates(matches)}. Use a workspace id or slug instead.`
      );
    }
    return matches[0]!;
  }

  if (workspaces.length === 1) {
    return workspaces[0]!;
  }

  if (workspaces.length === 0) {
    throw new Error('No accessible workspaces found for the current CLI login.');
  }

  throw new Error(
    `Multiple workspaces are available; pass --workspace or run \`lody workspace use <selector>\`. Candidates: ${formatWorkspaceCandidates(workspaces)}`
  );
}

export function getAuthContextOrThrow(loggerName: string): AuthContext {
  const environment = getSessionCommandEnvironment();
  if (environment) return environment.auth;
  const authClient = new AuthClient(getLogger(loggerName));
  const authInfo = authClient.getAuthInfo();
  if (!authInfo) {
    throw new Error('Not logged in. Run `lody login` first.');
  }

  return {
    token: authInfo.token,
    userId: authInfo.user.id,
    userName: normalizeCliValue(authInfo.user.name ?? undefined) ?? authInfo.user.email,
    userEmail: authInfo.user.email,
    machineId: authInfo.machine.machineId as MachineId,
    machineName: authInfo.machine.machineName,
  };
}

const DAEMON_LOGIN_MISMATCH =
  'The CLI login no longer matches the running Lody daemon; restart the daemon to use the new login.';

export type ResolveWorkspaceOptions = {
  /** Resolve from the local workspace catalog instead of online discovery. */
  offline?: boolean;
  catalog?: Pick<LocalWorkspaceCatalogService, 'read'>;
};

/**
 * Workspace candidates for a standalone command: online discovery by default,
 * or the active entries the daemon last cached for this login with `--offline`.
 */
export async function listWorkspaceCandidates(
  auth: AuthContext,
  options: ResolveWorkspaceOptions & { selector?: string } = {}
): Promise<WorkspaceSummary[]> {
  if (options.offline !== true) return await listWorkspacesForToken(auth.token);
  const snapshot = await Effect.runPromise((options.catalog ?? makeLocalWorkspaceCatalog()).read());
  let workspaces =
    snapshot.identity?.userId === auth.userId
      ? snapshot.workspaces.filter((workspace) => workspace.state === 'active')
      : [];
  // A degraded catalog omits encrypted rows. Only an exact id or slug of a
  // readable row stays decidable; a name or default choice could be wrong.
  if (snapshot.encryptedCatalogUnavailable || snapshot.encryptedCatalogError) {
    const selector = normalizeCliValue(options.selector);
    const matches = workspaces.filter(
      (workspace) => selector && (workspace.workspaceId === selector || workspace.slug === selector)
    );
    if (matches.length !== 1)
      throw new Error(
        'Encrypted workspace cache is unavailable; pass --workspace with a non-encrypted workspace id or slug, or run without --offline.',
        { cause: snapshot.encryptedCatalogError }
      );
    workspaces = matches;
  }
  if (workspaces.length === 0)
    throw new Error(
      'No workspaces are cached locally for the current CLI login; run without --offline.'
    );
  return workspaces.map(({ workspaceId, name, slug, role, contentMode, genesisHash }) => ({
    id: workspaceId,
    name,
    slug,
    role,
    ...(contentMode ? { contentMode } : {}),
    ...(genesisHash ? { genesisHash } : {}),
  }));
}

export function resolveWorkspaceSelectorEnv(selector?: string): string | undefined {
  return (
    normalizeCliValue(selector) ??
    normalizeCliValue(process.env.LODY_WORKSPACE) ??
    normalizeCliValue(process.env.LODY_WORKSPACE_ID)
  );
}

export function parsePositiveIntOption(value: string, optionName: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0 || String(parsed) !== value.trim()) {
    throw new Error(`Invalid ${optionName}: ${value}. Expected a positive integer.`);
  }
  return parsed;
}

export async function resolveWorkspaceOrThrow(
  auth: AuthContext,
  selector?: string,
  options: ResolveWorkspaceOptions = {}
): Promise<WorkspaceSummary> {
  const environment = getSessionCommandEnvironment();
  if (environment) {
    if (auth !== environment.auth) throw new Error('Session command identity mismatch');
    return selectWorkspaceSummary([environment.workspace], selector);
  }
  const effectiveSelector = resolveWorkspaceSelectorEnv(selector);
  // A daemon command is bound to the daemon's workspace, whose access the daemon
  // already tracks; enumerating every workspace of the login adds only a
  // network dependency.
  const daemon = getDaemonWorkspace();
  const access = daemon?.readAccess?.();
  if (daemon && access && access.status !== 'unknown') {
    if (auth.userId !== daemon.userId || auth.machineId !== daemon.machineId)
      throw new Error(DAEMON_LOGIN_MISMATCH);
    if (access.status === 'unauthorized')
      throw new Error('CLI token is invalid or expired. Run `lody login` again.');
    if (access.status === 'revoked')
      throw new Error(`Workspace access was revoked: ${daemon.workspaceId}`);
    if (
      access.workspace.id !== daemon.workspaceId ||
      (effectiveSelector &&
        findWorkspacesBySelector([access.workspace], effectiveSelector).length === 0)
    )
      throw new Error('Daemon command workspace mismatch');
    return access.workspace;
  }
  const fallbackSelector = effectiveSelector ?? readDefaultWorkspaceId(auth.userId);
  return selectWorkspaceSummary(
    await listWorkspaceCandidates(auth, { ...options, selector: fallbackSelector }),
    fallbackSelector
  );
}

const DAEMON_RPC_PROXY_FALLBACK_CODES = new Set([
  'daemon_identity_mismatch',
  'workspace_runtime_unavailable',
  'remote_rpc_unavailable',
]);

function isDaemonRpcProxyEligibleMethod(method: LoroStreamsRpcMethod): boolean {
  if (isOwnerScopedEncryptedRpcMethod(method)) return false;
  if (
    method === 'session/history-read' ||
    method === 'session/history-write' ||
    method === 'session/history-subscribe' ||
    method === 'session/history-unsubscribe'
  ) {
    return false;
  }
  return true;
}

/** Desktop controls use daemon identity and metadata. Only the final Streams client
 * creates the request id, reply stream, expiry and signed bytes. */
export async function sendDesktopSessionControl(
  auth: AuthContext,
  manager: LoroDocumentManager,
  request: LocalMachineRpcRequest
) {
  const denied = { ok: false as const, error: 'session_control_denied' };
  if (
    (request.method !== 'session/cancel' && request.method !== 'session/steer') ||
    manager.isEncryptedWorkspace() ||
    request.machineId === auth.machineId ||
    request.ownerSessionId !== undefined ||
    (request.method === 'session/steer' && request.params.userId !== auth.userId)
  )
    return denied;
  const id = request.params.sessionId as SessionId;
  const record = await manager.repo.getDocMeta(getSessionRoomId(id));
  if (
    !record?.meta ||
    isLoroRepoDocDeleted(record) ||
    record.meta.isArchived ||
    record.meta.machineId !== request.machineId ||
    record.meta.userId !== auth.userId
  )
    return denied;
  const session = { ...(record.meta as SessionMeta), id };
  const result = await withMachineRpcClient(
    {
      auth,
      workspaceId: request.workspaceId as WorkspaceId,
      machineId: request.machineId as MachineId,
      control: { manager, session, requireOwnerProof: true },
    },
    async (client) => {
      if (request.method === 'session/cancel')
        return client.requestSessionCancel({ ...request.params, timeoutMs: 30_000 });
      const inputConfig = normalizeSessionTurnInputConfig(request.params.inputConfig);
      if (!inputConfig) throw new Error('invalid_steer');
      return client.requestSessionSteer({ ...request.params, inputConfig, userId: auth.userId });
    }
  );
  return result
    ? { ok: true as const, result }
    : { ok: false as const, error: 'session_control_unconfirmed' };
}

export async function withMachineRpcClient<T>(
  args: {
    auth: AuthContext;
    workspaceId: WorkspaceId;
    machineId: MachineId;
    localIpcOptions?: LocalIpcDiscoveryOptions;
    control?: { session: SessionMeta; manager: LoroDocumentManager; requireOwnerProof?: boolean };
  },
  fn: (client: LoroStreamsMachineRpcClient) => Promise<T>
): Promise<T> {
  const encrypted = resolveEncryptedMachineRpc(args.workspaceId);
  if (encrypted && args.control?.requireOwnerProof) throw new Error('session_control_denied');
  if (encrypted) return await withEncryptedMachineRpcClient(args, encrypted, fn);
  const logger = getLogger('session');
  const webSocketEnabled = resolveCliLoroStreamsWebSocketEnabled(
    undefined,
    process.env.LODY_LORO_STREAMS_WS_ENABLED
  );

  let directStreamClientPromise: Promise<LoroStreamsJsonStreamClient> | null = null;
  const getDirectStreamClient = (): Promise<LoroStreamsJsonStreamClient> => {
    if (!directStreamClientPromise) {
      directStreamClientPromise = (async () => {
        if (!LODY_AUTH_URL) throw new Error('Cloud machine RPC requires LODY_AUTH_URL');
        const streamsTokenProvider = createCloudStreamsTokenPort({
          token: args.auth.token,
          authBaseUrl: LODY_AUTH_URL,
          authSiteUrl: LODY_AUTH_SITE_URL,
          logger,
        }).createTokenProviderLegacy({ workspaceId: args.workspaceId });
        const baseUrl = await prepareCliStreamsGatewayBaseUrl(streamsTokenProvider);
        const configuredTimeout = Number.parseInt(
          process.env.LODY_LORO_RPC_CONNECT_TIMEOUT_MS ?? '',
          10
        );
        const authCallback = streamsTokenProvider.createAuthCallback();
        return createLoroStreamsJsonStreamClient({
          host: cliStreamsHost,
          bucketId: LORO_STREAMS_BUCKET_ID,
          getToken: () => streamsTokenProvider.getToken(),
          auth: authCallback,
          getBaseUrl: () => streamsTokenProvider.getGatewayBaseUrl() ?? baseUrl,
          ...loroStreamsWebSocketOptions(
            webSocketEnabled,
            baseUrl,
            args.workspaceId,
            webSocketEnabled ? createLoroStreamsWebSocketAuth(authCallback) : undefined
          ),
          shardUrls: getLoroStreamsShardUrls(baseUrl, streamsTokenProvider.getShardHostSuffix()),
          fetchImpl: getCliHttpFetch({ logger }),
          timeout: {
            connectTimeoutMs:
              configuredTimeout > 0
                ? configuredTimeout
                : DEFAULT_LORO_STREAMS_RPC_CONNECT_TIMEOUT_MS,
          },
        });
      })();
    }
    return directStreamClientPromise;
  };

  const lazyDirectStreamClient: LoroStreamsJsonStreamClient = {
    webSocketEnabled,
    ensureJsonStream: async (streamId, retentionSeconds) =>
      await (await getDirectStreamClient()).ensureJsonStream(streamId, retentionSeconds),
    appendJson: async (streamId, payload) =>
      await (await getDirectStreamClient()).appendJson(streamId, payload),
    readJsonLive: async (streamId, state, onBatch, liveOptions) =>
      await (await getDirectStreamClient()).readJsonLive(streamId, state, onBatch, liveOptions),
  };

  const control = args.control;
  const machine =
    control && (await control.manager.repo.getDocMeta(getMachineRoomId(args.machineId)));
  const signSessionControl =
    control &&
    machineSupportsProtocolCapability(
      machine?.meta as MachineMeta | undefined,
      'verifiedSessionControl'
    )
      ? async (intent: string, requestId: string) => {
          const child = control.session;
          const parent = child.parentSessionId
            ? await control.manager.repo.getDocMeta(getSessionRoomId(child.parentSessionId))
            : undefined;
          const parentMeta =
            parent && !parent.deleted
              ? { ...(parent.meta as SessionMeta), id: child.parentSessionId! }
              : undefined;
          const root = parentMeta && isContainedSession(child, parentMeta) ? parentMeta : child;
          if (
            control.requireOwnerProof &&
            child.parentSessionId &&
            (!parentMeta || parentMeta.userId !== args.auth.userId || root === child)
          )
            throw new Error('session_control_denied');
          return mintCliSessionHistoryReadProof({
            token: args.auth.token,
            authBaseUrl: LODY_AUTH_URL,
            authSiteUrl: LODY_AUTH_SITE_URL,
            logger,
            workspaceId: args.workspaceId,
            machineId: args.machineId,
            sessionId: child.id,
            sourceMachineId: args.auth.machineId,
            rootSessionId: root.id,
            sessionOwnerUserId: root.userId,
            localProjectId:
              child.project?.kind === 'local' ? child.project.localProjectId : undefined,
            requester: control.requireOwnerProof ? undefined : getSessionHistoryRequester(),
            edit: true,
            requestId,
            intentDigest: createHash('sha256')
              .update('lody.session-control.v1\0')
              .update(intent)
              .digest('hex'),
          });
        }
      : undefined;
  if (
    control?.requireOwnerProof &&
    (!signSessionControl ||
      !machine ||
      isLoroRepoDocDeleted(machine) ||
      machine.meta?.ownerUserId !== args.auth.userId)
  )
    throw new Error('session_control_denied');
  let daemonUnavailable = false;
  const client = new LoroStreamsMachineRpcClient({
    workspaceId: args.workspaceId,
    machineId: args.machineId,
    streamClient: lazyDirectStreamClient,
    signSessionControl,
    proxyCall: async (method, params, timeoutMs) => {
      if (daemonUnavailable || !isDaemonRpcProxyEligibleMethod(method)) {
        return 'fallback';
      }
      const parsedRequest = LocalMachineRpcRequestSchema.safeParse({
        machineId: args.machineId,
        workspaceId: args.workspaceId,
        method,
        params,
        ...(timeoutMs > 0 ? { timeoutMs } : {}),
      });
      if (!parsedRequest.success) {
        return 'fallback';
      }
      const deadlineAtMs = timeoutMs > 0 ? Math.round(getServerNow() + timeoutMs) : undefined;
      const outcome = await Effect.runPromise(
        Effect.result(
          makeLocalControlClientAuto(args.localIpcOptions).machineRpcProxy(
            {
              requesterUserId: args.auth.userId,
              requesterMachineId: args.auth.machineId,
              ...(deadlineAtMs !== undefined ? { deadlineAtMs } : {}),
              request: parsedRequest.data,
            },
            { timeoutMs: Math.max(1, timeoutMs) }
          )
        )
      );
      if (outcome._tag === 'Failure') {
        const isSafePreDispatchFallback =
          (outcome.failure instanceof IpcConnectError && outcome.failure.beforeConnect === true) ||
          (outcome.failure instanceof IpcProtocolError &&
            (outcome.failure.status === 404 || outcome.failure.status === 501));
        if (isSafePreDispatchFallback) {
          daemonUnavailable = true;
          return 'fallback';
        }
        // An older local daemon proxy rejects newer optional fields on read-only
        // `session/live-status` before dispatch (HTTP 400 `invalid_request`).
        // Fall back to direct Streams only for that read; write methods stay non-replayable.
        if (
          method === 'session/live-status' &&
          outcome.failure instanceof IpcProtocolError &&
          outcome.failure.status === 400 &&
          outcome.failure.errorCode === 'invalid_request'
        ) {
          return 'fallback';
        }
        return null;
      }
      const response = outcome.success;
      if (!response.ok) {
        if (response.code === 'timeout') {
          return null;
        }
        if (response.code && DAEMON_RPC_PROXY_FALLBACK_CODES.has(response.code)) {
          daemonUnavailable = true;
          return 'fallback';
        }
      }
      return response;
    },
    rpcVersion: LORO_STREAMS_RPC_VERSION,
    retentionSeconds: LORO_STREAMS_RPC_RETENTION_SECONDS,
    now: getServerNow,
    logger,
  });
  try {
    await client.start();
    return await fn(client);
  } finally {
    client.stop();
  }
}

async function withEncryptedMachineRpcClient<T>(
  args: { workspaceId: WorkspaceId; machineId: MachineId },
  manager: LoroDocumentManager,
  fn: (client: LoroStreamsMachineRpcClient) => Promise<T>
): Promise<T> {
  const client = new LoroStreamsMachineRpcClient({
    workspaceId: args.workspaceId,
    machineId: args.machineId,
    encryptedQuery: async (method, params, timeoutMs) =>
      await callEncryptedReadFeature({
        workspaceId: args.workspaceId,
        machineId: args.machineId,
        method,
        params,
        timeoutMs,
        request: async (input) =>
          (await manager.requestEncryptedFeature(input)) ?? {
            ok: false,
            error: 'Encrypted machine request timed out.',
          },
        supportsRemoteControl: async () =>
          machineSupportsProtocolCapability(
            (await manager.repo.getDocMeta(getMachineRoomId(args.machineId)))?.meta as
              | MachineMeta
              | undefined,
            MACHINE_PROTOCOL_CAPABILITIES.e2eeRemoteControl
          ),
      }),
  });
  try {
    return await fn(client);
  } finally {
    client.stop();
  }
}

export function assertStandaloneEncryptedRoostOwner(
  ownerMachineId: MachineId,
  localMachineId: MachineId
): void {
  if (ownerMachineId !== localMachineId) {
    throw new Error(
      'Standalone CLI history access for encrypted Roost requires a session owned by this machine.'
    );
  }
}

export function createCommandSessionHistoryFactory(
  getManager: () => LoroDocumentManager,
  auth: AuthContext,
  workspaceId: WorkspaceId,
  withRpc: typeof withMachineRpcClient = withMachineRpcClient,
  options?: { readonly offline?: boolean }
) {
  const encryptedDirectWriteFactory = createEncryptedRoostDirectWriteFactory(getManager);
  return createRoostSessionBackendFactory(async (doc) => {
    const manager = getManager();
    const meta = await doc.getMetaState();
    if (!meta?.machineId || meta.id !== doc.sessionId)
      throw new Error('Session history owner is unavailable');
    if (manager.hasNativeRoostHistory?.(doc.sessionId)) {
      const isLocalOwner = meta.machineId === auth.machineId;
      if (manager.isEncryptedWorkspace()) {
        const readAliveOwnerMachine = async (): Promise<MachineMeta | undefined> => {
          const record = await manager.repo.getDocMeta(getMachineRoomId(meta.machineId));
          if (!record || isLoroRepoDocDeleted(record)) return undefined;
          return record.meta as MachineMeta | undefined;
        };
        if (options?.offline === true) {
          assertStandaloneEncryptedRoostOwner(meta.machineId, auth.machineId);
        } else if (isLocalOwner) {
          await manager
            .pullNativeRoostHistory(doc.sessionId, {
              timeoutMs: SYNC_CONFIRMATION_TIMEOUT_MS,
            })
            .catch(() => false);
        } else {
          const ownerMachine = await readAliveOwnerMachine();
          if (ownerMachine && !machineSupportsE2eeRoostStreams(ownerMachine)) {
            throw new Error(
              'Update Lody on the conversation machine to use encrypted Roost history.'
            );
          }
          await manager.pullNativeRoostHistoryOrThrow(doc.sessionId, {
            timeoutMs: SYNC_CONFIRMATION_TIMEOUT_MS,
            reason: 'command-read',
          });
        }
        const services = await manager.createNativeRoostSessionServices(doc, {
          remotePeerWrite: !isLocalOwner,
          disableAutoRead: true,
        });
        if (!isLocalOwner) {
          return guardRemoteEncryptedNativeRoostServices(services, async () => {
            const ownerMachine = await readAliveOwnerMachine();
            if (!machineSupportsE2eeRoostStreams(ownerMachine)) {
              throw new Error(
                'Update Lody on the conversation machine to use encrypted Roost history.'
              );
            }
          });
        }
        return services;
      }
      if (isLocalOwner) {
        if (options?.offline !== true) {
          await manager.pullNativeRoostHistoryOrThrow(doc.sessionId, {
            timeoutMs: SYNC_CONFIRMATION_TIMEOUT_MS,
            reason: 'command-read',
          });
        }
        return await manager.createNativeRoostSessionServices(doc, {
          remotePeerWrite: false,
          disableAutoRead: true,
        });
      }
      if (options?.offline === true) {
        throw new Error(
          'Cannot access session history owned by another machine in --offline mode.'
        );
      }
    }
    if (manager.isEncryptedWorkspace()) {
      if (options?.offline === true) {
        assertStandaloneEncryptedRoostOwner(meta.machineId, auth.machineId);
        if (!doc.encryptedRepositoryDirectory) {
          throw new Error('The local encrypted Roost store is unavailable.');
        }
        return await createRoostNodeSessionServices(doc);
      }
      return createRoostRemoteReadSessionServices(
        doc,
        {
          getSync: () => manager.getRoostRemoteReadSync(),
          ensureSync: () => manager.ensureRoostRemoteReadSync(),
          subscribe: (sessionId, listener) => manager.subscribeRoostRemoteRead(sessionId, listener),
        },
        encryptedDirectWriteFactory,
        meta,
        { directStreamsWrites: true }
      );
    }
    const target = { auth, workspaceId, machineId: meta.machineId };
    const machine = (await manager.repo.getDocMeta(getMachineRoomId(meta.machineId)))?.meta as
      | MachineMeta
      | undefined;
    resolveNewSessionHistoryBackend(machine, { requested: 'roost' });
    const historyTarget = async () => {
      const child = await doc.getMetaState();
      if (!child?.machineId) throw new Error('Session history owner is unavailable');
      const parent = child.parentSessionId
        ? await manager.repo.getDocMeta(getSessionRoomId(child.parentSessionId))
        : undefined;
      const parentMeta = parent
        ? { ...(parent.meta as SessionMeta), id: child.parentSessionId! }
        : undefined;
      const root =
        parent && !parent.deleted && isContainedSession(child, parentMeta) ? parentMeta! : child;
      return {
        sourceMachineId: auth.machineId,
        rootSessionId: root.id,
        sessionOwnerUserId: root.userId,
        localProjectId: child.project?.kind === 'local' ? child.project.localProjectId : undefined,
      };
    };
    const mintReadProof = async () => {
      return await mintCliSessionHistoryReadProof({
        ...(await historyTarget()),
        token: auth.token,
        authBaseUrl: LODY_AUTH_URL,
        authSiteUrl: LODY_AUTH_SITE_URL,
        logger: getLogger('session'),
        workspaceId,
        machineId: meta.machineId,
        sessionId: doc.sessionId,
        requester: getSessionHistoryRequester(),
      });
    };
    return createRoostRpcSessionServices(doc, {
      coherentInspection: machineSupportsSessionHistoryInspection(machine),
      read: async (query) => {
        const readProof = await mintReadProof();
        const response = await withRpc(target, (client) =>
          client.requestSessionHistoryRead({
            sessionId: doc.sessionId,
            ownerSessionId: meta.id,
            query,
            readProof,
          })
        );
        if (!response) throw new Error('Owner history read timed out');
        return response;
      },
      subscribe: async (subscription, onPublication, signal) => {
        signal.throwIfAborted();
        const readProof = await mintReadProof();
        signal.throwIfAborted();
        const end = await withRpc(target, (client) =>
          client.requestSessionHistorySubscription({
            sessionId: doc.sessionId,
            ownerSessionId: meta.id,
            subscription,
            onPublication,
            signal,
            readProof,
          })
        );
        if (!signal.aborted && (!end || end.event !== 'closed' || end.error))
          throw new Error(end?.event === 'closed' ? end.error : 'Owner history subscription ended');
      },
      write: async (operation, payload) => {
        const requestId = crypto.randomUUID();
        const intentDigest = await sessionHistoryWriteIntentDigest(requestId, operation, payload);
        const writeProof = await mintCliSessionHistoryReadProof({
          ...(await historyTarget()),
          token: auth.token,
          authBaseUrl: LODY_AUTH_URL,
          authSiteUrl: LODY_AUTH_SITE_URL,
          logger: getLogger('session'),
          workspaceId,
          machineId: meta.machineId,
          sessionId: doc.sessionId,
          requester: getSessionHistoryRequester(),
          edit: true,
          requestId,
          intentDigest,
        });
        if (!(await manager.waitUntilMetaSynced({ timeoutMs: SYNC_CONFIRMATION_TIMEOUT_MS })))
          throw new Error('Session metadata has not reached its history owner');
        const response = await withRpc(target, (client) =>
          client.requestSessionHistoryWrite({
            sessionId: doc.sessionId,
            ownerSessionId: meta.id,
            operation,
            payload,
            writeProof,
            requestId,
          })
        );
        if (!response) throw new Error('Owner history write timed out');
        return response;
      },
    });
  });
}

const withCommandManager = makeWorkspaceCommandManagers<LoroDocumentManager>();

/** Command access is local and grants nothing by itself: the machine's start claim decides. */
export async function checkEncryptedCommandAccess(
  manager: Pick<LoroDocumentManager, 'authorizeEncryptedMachine'>,
  commandUserId: string,
  target: Parameters<EncryptedCommandAccess>[0]
): ReturnType<EncryptedCommandAccess> {
  if (target.requesterUserId !== commandUserId)
    return { allowed: false, reason: 'requester_not_member' };
  return (await manager.authorizeEncryptedMachine(target.machineId, target.localProjectId))
    ? { allowed: true }
    : { allowed: false, reason: target.localProjectId ? 'project_not_shared' : 'not_visible' };
}

/** This machine has no usable local ledger for the workspace, so the command cannot proceed. */
export function describeEncryptedCommandFailure(workspaceId: string, error: unknown): Error {
  const code = error instanceof Error ? error.message : '';
  if (code !== 'e2ee_pairing_required' && code !== 'e2ee_waiting_for_key')
    return error instanceof Error ? error : new Error(String(error));
  return new Error(
    `This machine cannot open encrypted workspace ${workspaceId} (${code}). Pair this machine with the workspace, or wait for its key, then retry.`,
    { cause: error }
  );
}

export async function withWorkspaceManager<T>(
  auth: AuthContext,
  workspace: WorkspaceSummary,
  loggerName: string,
  fn: (manager: LoroDocumentManager) => Promise<T>,
  options?: { offline?: boolean }
): Promise<T> {
  if (
    workspace.contentMode !== undefined &&
    workspace.contentMode !== 'plaintext' &&
    workspace.contentMode !== 'e2ee'
  )
    throw new Error('workspace_mode_unsupported');
  if (isLocalOnlyWorkspaceId(workspace.id)) {
    const rustDaemon = await detectRunningRustDaemon();
    if (rustDaemon) {
      throw new Error(
        `Local workspace '${workspace.id}' is owned by a running Rust daemon, which stores local data separately from the legacy TypeScript CLI. Use the Rust \`lody\` binary, the desktop app, or a supported command (session list/create/chat/status/history/cancel/archive, project add/list) instead.`
      );
    }
  }
  assertRetainedE2eeModeAllowsOpen(auth.userId, workspace);
  const environment = getSessionCommandEnvironment();
  if (environment) {
    if (auth !== environment.auth || workspace.id !== environment.workspace.id)
      throw new Error('Session command workspace mismatch');
    return fn(environment.manager);
  }
  const daemon = getDaemonWorkspace();
  if (daemon) {
    // A daemon-executed command never opens a second replica of its own workspace,
    // and never writes into it under a different identity.
    if (workspace.id !== daemon.workspaceId) throw new Error('Daemon command workspace mismatch');
    if (auth.userId !== daemon.userId || auth.machineId !== daemon.machineId)
      throw new Error(DAEMON_LOGIN_MISMATCH);
    return fn(daemon.manager);
  }
  // One-shot commands write directly into the workspace repo and rely on
  // Loro Streams to reach the cloud (and the daemon); without the remote
  // transport the write would silently strand in the local SQLite store.
  const authBaseUrl = LODY_AUTH_URL;
  const authSiteUrl = LODY_AUTH_SITE_URL;
  if (!authBaseUrl) {
    throw new Error('Cloud workspace commands require LODY_AUTH_URL');
  }
  const commandAuth = { ...auth };
  const logger = getLogger(loggerName);
  return withCommandManager(
    workspace.id,
    {
      userId: commandAuth.userId,
      token: commandAuth.token,
      machineId: commandAuth.machineId,
      authBaseUrl,
      authSiteUrl,
    },
    async () => {
      let manager: LoroDocumentManager;
      let resolveRemovalOwner: (value: LoroDocumentManager | null) => void = () => {};
      const removalOwner = new Promise<LoroDocumentManager | null>((resolve) => {
        resolveRemovalOwner = resolve;
      });
      const e2ee =
        workspace.contentMode === 'e2ee'
          ? await (
              await import('./e2ee/workspace-legacy')
            )
              .openCliE2eeWorkspaceLegacy({
                machineId: commandAuth.machineId,
                accountId: commandAuth.userId,
                workspaceId: workspace.id,
                genesisHash: workspace.genesisHash ?? '',
                cloud: createCloudE2eePort({ token: commandAuth.token, authBaseUrl, logger }),
                onUnavailable: () => logger.debug('e2ee_background_unavailable'),
                onRemoved: async (_reason, recorded) => {
                  const owner = await removalOwner;
                  if (!owner) return;
                  if (recorded) await owner.drainForEncryptedRemoval(() => owner.cleanUp());
                  else await owner.cleanUp();
                },
              })
              .catch((error: unknown) => {
                throw describeEncryptedCommandFailure(workspace.id, error);
              })
          : undefined;
      manager = await LoroDocumentManager.create(
        workspace.id as WorkspaceId,
        commandAuth.userId,
        logger,
        {
          attachRemoteOnCreate: !e2ee && options?.offline !== true,
          offline: options?.offline === true,
          attachCloudEphemeralSinks: false,
          encryptedWorkspace: e2ee,
          streamsTokens:
            options?.offline === true
              ? undefined
              : (e2ee?.tokens ??
                createCloudStreamsTokenPort({
                  token: commandAuth.token,
                  authBaseUrl,
                  authSiteUrl,
                  logger,
                })),
          cloudBilling: createCloudBillingPort({ token: commandAuth.token }),
          localMachineId: commandAuth.machineId,
          sessionHistoryFactory: createCommandSessionHistoryFactory(
            () => manager,
            commandAuth,
            workspace.id as WorkspaceId,
            undefined,
            { offline: options?.offline === true }
          ),
        }
      ).catch(async (error: unknown) => {
        resolveRemovalOwner(null);
        // The manager owns `e2ee.close()` only once created; otherwise close the
        // opened custody/history/refresh owner here, keeping the original error.
        await e2ee?.close().catch((cleanup: unknown) => {
          logger.debug(`e2ee_cleanup_failed: ${formatErrorMessage(cleanup)}`);
        });
        throw error;
      });
      resolveRemovalOwner(manager);
      // E2EE local acceptance never waits for a token or network connection.
      if (e2ee && options?.offline !== true) {
        manager.enableEncryptedCommandRoostRemoteRead();
        void manager
          .attachRemoteStreamsTransport()
          .catch(() => logger.debug('e2ee_background_unavailable'));
      }
      return manager;
    },
    (manager) =>
      manager.isEncryptedWorkspace()
        ? runWithEncryptedCommandAccess(
            (target) => checkEncryptedCommandAccess(manager, commandAuth.userId, target),
            () =>
              runWithEncryptedCommandManager({ workspaceId: workspace.id, manager }, () =>
                fn(manager)
              )
          )
        : fn(manager),
    (error) => {
      getLogger(loggerName).debug(
        `Failed to clean up workspace manager for ${workspace.id}: ${formatErrorMessage(error)}`
      );
    }
  );
}

export async function ensureWorkspaceMetaSynced(
  manager: Pick<LoroDocumentManager, 'waitUntilMetaSynced'>,
  reason: string
): Promise<void> {
  const synced = await manager.waitUntilMetaSynced({
    reason,
    timeoutMs: SYNC_CONFIRMATION_TIMEOUT_MS,
  });
  if (!synced) {
    throw new Error(
      `Workspace metadata changes were not confirmed by Loro Streams (${reason}). Retry the command after checking network connectivity.`
    );
  }
}

function buildOfflineHint(error: unknown): WorkspaceSyncUnavailableError {
  return new WorkspaceSyncUnavailableError({
    message: `${formatErrorMessage(error)} Use --offline to read the local cache without syncing.`,
    cause: error,
  });
}

function buildPrewriteSyncError(error: unknown): WorkspaceSyncUnavailableError {
  return new WorkspaceSyncUnavailableError({
    message: `${formatErrorMessage(error)} Retry after checking network connectivity; no changes were written.`,
    cause: error,
  });
}

export async function syncWorkspaceMetaForRead(
  manager: Pick<LoroDocumentManager, 'syncMetaOrThrow'>,
  reason: string
): Promise<void> {
  try {
    await manager.syncMetaOrThrow({ reason });
  } catch (error) {
    throw reason.endsWith(':prewrite') ? buildPrewriteSyncError(error) : buildOfflineHint(error);
  }
}

export async function syncDocForRead(
  manager: Pick<LoroDocumentManager, 'syncDocOrThrow'>,
  docId: string,
  reason: string,
  options: { retainLoadedDocs?: boolean } = {}
): Promise<void> {
  try {
    await manager.syncDocOrThrow(docId, {
      reason,
      ...(options.retainLoadedDocs !== undefined
        ? { retainLoadedDocs: options.retainLoadedDocs }
        : {}),
    });
  } catch (error) {
    throw buildOfflineHint(error);
  }
}

export async function listAliveDocMetas<Meta>(
  manager: LoroDocumentManager,
  predicate: (roomId: string) => boolean
): Promise<Array<{ roomId: string; meta: Meta }>> {
  const roomIds = await listAliveRoomIds(manager, predicate);
  const results = await Promise.all(
    roomIds.map(async (roomId) => {
      const record = await manager.repo.getDocMeta(roomId);
      if (!record?.meta || isLoroRepoDocDeleted(record)) {
        return null;
      }
      return { roomId, meta: record.meta as Meta };
    })
  );

  return results.filter((result): result is { roomId: string; meta: Meta } => result !== null);
}

/**
 * Lists Session metadata with identity normalized from the authoritative room key.
 * Session metadata is patchable CRDT state and may be sparse, so its embedded id
 * must not be trusted for discovery or identity.
 */
export async function listAliveSessionMetas(
  manager: LoroDocumentManager
): Promise<Array<{ roomId: string; meta: SessionMeta }>> {
  const rows = await listAliveDocMetas<SessionMeta>(manager, isSessionDocRoomId);
  return rows.flatMap(({ roomId, meta }) => {
    const id = getSessionIdFromRoomId(roomId);
    return id === null ? [] : [{ roomId, meta: { ...meta, id } }];
  });
}

function readExplicitLocalControlTimeoutMs(
  env: NodeJS.ProcessEnv = process.env
): number | undefined {
  const raw = normalizeCliValue(env.LODY_SESSION_LOCAL_CONTROL_TIMEOUT_MS);
  if (!raw) {
    return undefined;
  }

  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return undefined;
  }
  return parsed;
}

/**
 * Bound each CLI local-control request by the work the daemon owns, matching
 * Electron and Web clients instead of cutting off cold runtime installs at 30s.
 * An explicit `LODY_SESSION_LOCAL_CONTROL_TIMEOUT_MS` env override still wins.
 */
export function resolveCliLocalControlTimeoutMs(
  message: LocalSessionControlRequest,
  env: NodeJS.ProcessEnv = process.env
): number {
  const override = readExplicitLocalControlTimeoutMs(env);
  if (override !== undefined) {
    return override;
  }
  switch (message.type) {
    case 'machine/acp-capabilities-refresh':
      return ACP_CAPABILITIES_REFRESH_CLIENT_BACKSTOP_MS;
    case 'machine/provider-rate-limits-refresh':
      return PROVIDER_RATE_LIMITS_REFRESH_CLIENT_BACKSTOP_MS;
    case 'machine/acp-authenticate':
    case 'machine/acp-binary-install':
      return LOCAL_CONTROL_BINARY_INSTALL_TIMEOUT_MS;
    default:
      return DEFAULT_LOCAL_CONTROL_TIMEOUT_MS;
  }
}

export async function ensureDaemonReachable(options: LocalIpcDiscoveryOptions = {}): Promise<void> {
  const usesDefaultDiscovery = !options.runFilePath && !options.socketPath;
  if (usesDefaultDiscovery) {
    const route = resolveAppServerRoute();
    if (route.active) {
      try {
        await withAppServerPipeClient(
          {
            endpoint: route.discovery.parsedEndpoint.endpoint,
            connectTimeoutMs: DAEMON_HEALTH_PROBE_TIMEOUT_MS,
            requestTimeoutMs: DAEMON_HEALTH_PROBE_TIMEOUT_MS,
          },
          async (client) => {
            await client.ping(DAEMON_HEALTH_PROBE_TIMEOUT_MS);
          }
        );
        return;
      } catch (error) {
        throw mapAppServerErrorToDaemonAvailability(error);
      }
    }
  }

  // Connectivity check only, matching the original behavior (HTTP 2xx = running).
  // A 2xx whose body fails health validation still means the daemon is serving
  // the probe (e.g. CLI/daemon version skew), so we must not report it as down.
  const outcome = await Effect.runPromise(
    Effect.result(
      makeLocalProbeClientAuto(options).health({
        timeoutMs: DAEMON_HEALTH_PROBE_TIMEOUT_MS,
      })
    )
  );
  if (outcome._tag === 'Failure') {
    if (
      outcome.failure instanceof IpcProtocolError &&
      typeof outcome.failure.status === 'number' &&
      outcome.failure.status >= 200 &&
      outcome.failure.status < 300
    ) {
      return;
    }
    if (usesDefaultDiscovery && outcome.failure instanceof IpcConnectError) {
      const upgradeError = detectAppServerUpgradeWhenLegacyMissing();
      if (upgradeError) throw upgradeError;
    }
    throw classifyLocalDaemonIpcError(outcome.failure);
  }
}

export type DispatchLocalControlOptions = LocalIpcDiscoveryOptions & {
  timeoutMs?: number;
  onResponse?: (response: LocalSessionControlResponse) => void;
};

export async function dispatchLocalControl(
  message: LocalSessionControlRequest,
  options: DispatchLocalControlOptions = {}
): Promise<LocalSessionControlResponse[]> {
  // Send the real request once. A health preflight doubles local IPC traffic and
  // cannot distinguish a daemon that exits between the probe and the request.
  const outcome = await Effect.runPromise(
    Effect.result(
      makeLocalControlClientAuto(options).sessionControl(message, {
        timeoutMs: options.timeoutMs ?? resolveCliLocalControlTimeoutMs(message),
        onResponse: options.onResponse,
      })
    )
  );
  if (outcome._tag === 'Failure') {
    if (!options.runFilePath && !options.socketPath && outcome.failure instanceof IpcConnectError) {
      const upgradeError = detectAppServerUpgradeWhenLegacyMissing();
      if (upgradeError) throw upgradeError;
    }
    throw classifyLocalDaemonIpcError(outcome.failure);
  }
  return outcome.success;
}

export function resolveStructuredOutputMode(
  options: Pick<CommonCommandOptions, 'json' | 'jsonl'>
): 'human' | 'json' | 'jsonl' {
  if (options.json && options.jsonl) {
    throw new Error('Pass either --json or --jsonl, not both.');
  }
  if (options.json) {
    return 'json';
  }
  if (options.jsonl) {
    return 'jsonl';
  }
  return 'human';
}

export async function syncCommandTime(loggerName: string): Promise<void> {
  if (isTimeSynced()) {
    return;
  }

  const serverUrl = normalizeCliValue(LODY_SERVER_URL);
  if (!serverUrl) {
    return;
  }

  try {
    await syncTime(createServerTimeFetcher(`${serverUrl}/api/time`));
  } catch (error) {
    getLogger(loggerName).debug(
      `Failed to sync time with server ${serverUrl}: ${formatErrorMessage(error)}`
    );
  }
}

function shouldForceExitProcess(env: NodeJS.ProcessEnv = process.env): boolean {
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

async function exitOneShotCommand(code: number): Promise<void> {
  await closeLoginShellApplicationLegacy();
  process.exitCode = code;
  // Flush buffered analytics before the process can terminate: one-shot commands
  // may exit immediately and the flush timer is unref'd, so events would be lost.
  await flushTelemetry();
  if (!shouldForceExitProcess()) {
    return;
  }

  try {
    await Promise.all([flushWritableStream(process.stdout), flushWritableStream(process.stderr)]);
  } finally {
    process.exit(code);
  }
}

export async function runOneShotCommand(
  loggerName: string,
  options: Pick<CommonCommandOptions, 'json' | 'jsonl' | 'debug'>,
  action: () => Promise<void>,
  execution: { localOnly?: boolean } = {}
): Promise<void> {
  if (options.debug) {
    rootLogger.setDebug(true);
  }

  // Local maintenance must remain usable without cloud time or analytics setup.
  // Other commands start the analytics poster once (idempotent; no-op without a key).
  if (execution.localOnly !== true) initCliAnalytics();

  try {
    if (execution.localOnly !== true) await syncCommandTime(loggerName);
    await action();
    await exitOneShotCommand(0);
  } catch (error) {
    const commandError =
      error && typeof error === 'object'
        ? (error as { suppressCommandErrorOutput?: boolean; exitCode?: number })
        : undefined;
    const message = formatErrorMessage(error);
    if (commandError?.suppressCommandErrorOutput !== true) {
      if (options.json || options.jsonl) {
        printJson({ ok: false, error: message });
      } else {
        getLogger(loggerName).error(message);
      }
    }
    await exitOneShotCommand(commandError?.exitCode ?? 1);
  }
}
