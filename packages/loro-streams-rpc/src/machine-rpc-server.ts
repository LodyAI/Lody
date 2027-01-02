import {
  CODE_COLLAB_V3_MAX_MESSAGE_BYTES,
  isCodeCollabV3RemoteMethod,
  measureCodeCollabV3MessageBytes,
  type CodeCollabV3RemoteMethod,
} from '@lody/shared/code-collab-v3';
import type {
  ManagedDaemonUpgradeOptions,
  SessionHistoryPublication,
  SessionHistorySubscription,
  SessionHistorySubscriptionResponse,
} from '@lody/shared';
import {
  SESSION_HISTORY_SUBSCRIPTION_LEASE_MS,
  CodeCollabOpenDiffManifestRequestSchema,
  CodeCollabReadBlobRequestSchema,
  type CodeCollabDiffReadContext,
  type CodeCollabOpenDiffManifestRequest,
  type CodeCollabOpenDiffManifestResponse,
  type CodeCollabReadBlobRequest,
  type CodeCollabReadBlobResponse,
} from '@lody/shared';
import {
  AndroidEmulatorRemoteResponseSchema,
  type AndroidEmulatorRequest,
  type AndroidEmulatorResponse,
} from '@lody/shared';
import { getAndroidEmulatorViewerSecretContext } from './rpc-secret';
import {
  isSealedControlRpcMethod,
  LoroStreamsRpcResponseSchema,
  type SealedControlRpcMethod,
  type SealedControlRpcResponseMap,
} from './rpc';
import {
  classifyJsonStreamReadFailure,
  LORO_JSON_STREAM_START_OFFSET,
  resetJsonStreamReadState,
} from './stream-recovery';
import { AgentConfigExchanges } from './agent-config-exchange';
import {
  SorbetRemoteControlOperationSchema,
  SorbetRemoteResultEnvelopeSchema,
  type SessionWithdrawInputResponse,
  type SorbetRemoteControlOperation,
} from '@lody/shared/local-machine-rpc';
import type {
  AgentConfigControlOperation,
  AgentConfigControlResult,
  AgentConfigRpcResult,
  MachineBotRequestsRemoteControlResponse,
  MachineBotRequestsSealedOperation,
  MachineBotTriggersRemoteControlResponse,
  MachineBotTriggersSealedOperation,
  MachineGitHostControlOperation,
  MachineGitHostControlResult,
  MachineGitHostRemoteControlResponse,
  SessionBotRequestsResponse,
  SessionBotTriggersResponse,
  SorbetRemoteControlResponse,
} from '@lody/shared';
import {
  MachineBotRequestsSealedOperationSchema,
  MachineBotTriggersSealedOperationSchema,
  MachineGitHostControlOperationSchema,
} from '@lody/shared';
import { isE2eeReadQuery, type E2eeQueryInput, type E2eeQueryResult } from '@lody/shared/e2ee-rpc';
import {
  FileDownloadRequestSchema,
  SessionDirectoryListRequestSchema,
  type FileDownloadRequest,
  type FileDownloadResponse,
  type SessionDirectoryListRequest,
  type SessionDirectoryListResponse,
} from '@lody/shared';
import type { ProjectProbeLocalMemberResult } from '@lody/shared';
import type {
  RemoteAutomationHandshake,
  RemoteAutomationOperation,
  RemoteAutomationProof,
  RemoteAutomationRpcResult,
  RemoteAutomationEncryptedResponse,
} from '@lody/shared/automations';
import { remoteAutomationSecretEnvelopeSchema } from '@lody/shared/automations';
import type {
  BugReportClientLog,
  MachineMemoryRepoRequest,
  MachineMemoryRepoResponse,
  MemoryProviderRequest,
  MemoryProviderResponse,
} from '@lody/shared';
import {
  IosSimulatorRemoteResponseSchema,
  MachineGitHostRequestSecretEnvelopeSchema,
  MachineGitHostResultSecretEnvelopeSchema,
  type RpcSecretPublicKeyV2,
  type IosSimulatorRequest,
  type IosSimulatorResponse,
  type PreviewControlProof,
} from '@lody/shared';
import type {
  AgentConfigId,
  CodeCollabV2CheckPathsOk,
  CodeCollabV2CheckPathsRequest,
  CodeCollabV2InitDirectoryOk,
  CodeCollabV2InitDirectoryRequest,
  CodeCollabV2ListDirOk,
  CodeCollabV2ListDirRequest,
  CodeCollabV2Error,
  CodeCollabV2LspUnsupported,
  CodeCollabV2OpenAllChangesDiffRequest,
  CodeCollabV2OpenAllChangesDiffResponse,
  CodeCollabV2OpenCurrentDiffRequest,
  CodeCollabV2OpenCurrentDiffResponse,
  CodeCollabV2OpenTextOk,
  CodeCollabV2OpenTextRequest,
  CodeCollabV2OpenTurnDiffRequest,
  CodeCollabV2OpenTurnDiffResponse,
  CodeCollabV2RefreshTextRequest,
  CodeCollabV2RefreshTextResponse,
  CodeCollabV2SaveTextRequest,
  CodeCollabV2SaveTextResponse,
  CodeCollabV2SearchFilesOk,
  CodeCollabV2SearchFilesRequest,
  LocalProjectControlRequest,
  LocalProjectControlResponse,
  LocalProjectId,
  MachineAcpBinaryInstallResponse,
  MachineAcpBinaryProgressMessage,
  MachineAcpBinaryStatusResponse,
  MachineAcpAuthenticateResponse,
  MachineAcpAuthenticationProgressMessage,
  MachineAcpCapabilitiesRefreshResponse,
  MachineProviderRateLimitsRefreshResponse,
  MachineBugReportResponse,
  MachineId,
  MachinePiExtensionsResponse,
  MachinePingResponse,
  MachineRestartResponse,
  MachineStatusResponse,
  MachinePreviewControlResponse,
  MachineUpgradeResponse,
  PreviewTarget,
  PreviewTargetApproval,
  SessionCancelResponse,
  SessionTerminateResponse,
  SessionDispatchTurnInput,
  SessionDispatchTurnResponse,
  SessionHistoryReadResponse,
  SessionHistoryReadQuery,
  SessionHistoryWriteOperation,
  SessionHistoryWriteResponse,
  SessionEditAndResendResponse,
  SessionEditAndResendSpec,
  SessionForkResponse,
  SessionForkSpec,
  SessionGenerateTitleResponse,
  SessionGenerateTitleSpec,
  SessionSteerResponse,
  SessionGoalAction,
  SessionGoalResponse,
  SessionId,
  SessionPreviewCreateResponse,
  SessionPreviewRevokeResponse,
  SessionPreviewStatusResponse,
  SessionTurnInputConfig,
  WorkspaceId,
} from '@lody/shared';
import { LoroStreamsTokenAuthError } from '@lody/shared';
import {
  LocalMachineRpcRequestSchema,
  LocalMachineRpcResponseSchema,
  type LocalMachineRpcRequest,
  type LocalMachineRpcResponse,
} from '@lody/shared/local-machine-rpc';
import {
  CodeCollabV2CheckPathsRequestSchema,
  CodeCollabV2ErrorCodeSchema,
  normalizeSessionTurnInputConfig,
  CodeCollabV2InitDirectoryRequestSchema,
  CodeCollabV2ListDirRequestSchema,
  CodeCollabV2OpenAllChangesDiffRequestSchema,
  CodeCollabV2OpenCurrentDiffRequestSchema,
  CodeCollabV2OpenTextRequestSchema,
  CodeCollabV2OpenTurnDiffRequestSchema,
  CodeCollabV2RefreshTextRequestSchema,
  CodeCollabV2RpcContentEnvelopeSchema,
  CodeCollabV2SaveTextRequestSchema,
  CodeCollabV2SearchFilesRequestSchema,
  FilePreviewV3RequestSchema,
  FilePreviewV3ErrorCodeSchema,
  filePreviewV3Error,
  type FilePreviewV3Request,
  type FilePreviewV3Response,
} from '@lody/shared';
import {
  CodeCollabV2LspRpcParamsSchema,
  createEncryptedCodeCollabV2RpcResponseMeasurer,
  decryptCodeCollabV2RpcPayload,
  encryptCodeCollabV2RpcPayload,
  isOwnerScopedEncryptedRpcMethod,
  type LoroJsonStreamState,
  type LoroStreamsJsonStreamClient,
  LoroStreamsGatewayError,
  LoroStreamsRpcHandlerError,
  LORO_STREAMS_RPC_ERROR_CODES,
  LORO_STREAMS_RPC_RETENTION_SECONDS,
  LORO_STREAMS_RPC_VERSION,
  SessionHistoryReadRpcPayloadSchema,
  SessionHistorySubscriptionRpcPayloadSchema,
  SessionHistoryWriteRpcPayloadSchema,
  type LocalProjectGitStateRpcResponse,
  type LocalProjectListBranchesRpcResponse,
  type LoroSessionLiveStatusRpcResponse,
  LoroStreamsRpcRequestSchema,
  LoroSessionAutomationControlPayloadSchema,
  type LoroStreamsRpcRequest,
  type LoroStreamsRpcMethod,
  getLoroMachineRpcRequestStreamId,
} from './rpc';
import {
  createRpcSecretRecipient,
  encryptRpcSecret,
  getIosSimulatorViewerSecretContext,
  getAutomationResponseSecretContext,
  getMachineAcpAuthenticationInputSecretContext,
  getMachineAcpAuthorizationCodeSecretContext,
  requireRpcSecretRequestVersion,
  type RpcSecretRecipient,
} from './rpc-secret';

const JSON_RPC_VERSION = '2.0';
const MACHINE_LIFECYCLE_ACK_TIMEOUT_MS = 5_000;

// Upper bound on RPC handlers running at once on the shared per-machine request
// loop. Requests are dispatched concurrently (see `handleRequestBatch`) so a slow
// handler (e.g. a large turn diff) cannot head-of-line block independent reads;
// this cap keeps a burst of requests from spawning unbounded concurrent work and
// backpressures the read loop once saturated.
const DEFAULT_MAX_CONCURRENT_REQUESTS = 16;
// Dedicated concurrency for fast control-plane methods (chat dispatch, steer,
// terminate, cancel, ping, status). These handlers run in milliseconds, but on
// the shared semaphore they used to queue behind up to 16 in-flight code-collab diff
// handlers (500-2000ms each) because the intake loop acquires a slot per
// message. Control requests bypass the shared semaphore entirely; their tasks
// acquire from this small pool inside the task, so intake never blocks on them.
const DEFAULT_MAX_CONCURRENT_CONTROL_REQUESTS = 4;
const CONTROL_METHODS: ReadonlySet<string> = new Set([
  'machine/status',
  'machine/preview-control',
  'machine/automation-control',
  'machine/ping',
  'machine/restart',
  'machine/upgrade',
  'machine/acp-capabilities-refresh-cancel',
  'session/cancel',
  'session/live-status',
  'session/withdraw-input',
  'session/steer',
  'session/goal',
  'session/terminate',
  'session/dispatch-turn',
  'session/history-unsubscribe',
  'session/preview-status',
]);
const REQUEST_LOOP_RETRY_DELAY_MS = 1000;
const REQUEST_LOOP_RATE_LIMIT_INITIAL_DELAY_MS = 5_000;
const REQUEST_LOOP_RATE_LIMIT_MAX_DELAY_MS = 120_000;
const REQUEST_LOOP_REPEAT_WARN_INTERVAL_MS = 30_000;

const isRateLimitedGatewayError = (error: unknown, message: string): boolean => {
  if (error instanceof LoroStreamsGatewayError && error.status === 429) {
    return true;
  }
  const lower = message.toLowerCase();
  return (
    lower.includes('status=429') ||
    lower.includes('status 429') ||
    lower.includes('code=rate_limited') ||
    lower.includes('space egress rate limited')
  );
};

export const SESSION_HISTORY_PRECONDITION_CODES = [
  'session_metadata_pending',
  'session_owner_mismatch',
  'session_unavailable',
  'session_identity_mismatch',
  'session_backend_mismatch',
  'session_history_write_already_claimed',
] as const;
export type SessionHistoryRpcRejection = {
  readonly code: (typeof SESSION_HISTORY_PRECONDITION_CODES)[number];
  readonly message: string;
};
export type SessionHistoryRpcRequest = Extract<
  LoroStreamsRpcRequest,
  {
    method:
      | 'session/history-read'
      | 'session/history-subscribe'
      | 'session/history-unsubscribe'
      | 'session/history-write';
  }
>;
/** Host-owned durable refusals. A failed lookup/save must fail closed before history. */
export type SessionHistoryRpcRejectionStore = {
  get(request: SessionHistoryRpcRequest): Promise<SessionHistoryRpcRejection | null>;
  put(
    request: SessionHistoryRpcRequest,
    rejection: SessionHistoryRpcRejection,
    retainUntil?: number
  ): Promise<SessionHistoryRpcRejection>;
};
const isHistoryRequest = (request: LoroStreamsRpcRequest): request is SessionHistoryRpcRequest =>
  request.method === 'session/history-read' ||
  request.method === 'session/history-subscribe' ||
  request.method === 'session/history-unsubscribe' ||
  request.method === 'session/history-write';

const REDACTED_SEALED_CONTROL_LABELS: Record<SealedControlRpcMethod, string> = {
  'machine/sorbet-control': '[REDACTED SORBET CONTROL]',
  'machine/git-host-control': '[REDACTED GIT HOST CONTROL]',
  'machine/bot-triggers': '[REDACTED BOT TRIGGERS]',
  'machine/bot-requests': '[REDACTED BOT REQUESTS]',
};

const redactRpcRequestForLog = (raw: unknown): unknown => {
  if (typeof raw !== 'object' || raw === null) return raw;
  const request = raw as { method?: unknown; params?: unknown };
  if (
    typeof request.method === 'string' &&
    (request.method.startsWith('session/preview-') ||
      request.method === 'session/automation-control' ||
      request.method === 'ios-simulator/control' ||
      request.method === 'android-emulator/control')
  ) {
    return { method: request.method, params: '[REDACTED PREVIEW CONTROL]' };
  }
  if (typeof request.method === 'string' && isSealedControlRpcMethod(request.method)) {
    return { method: request.method, params: REDACTED_SEALED_CONTROL_LABELS[request.method] };
  }
  if (request.method === 'machine/agent-config') {
    return { method: request.method, params: '[REDACTED AGENT CONFIG]' };
  }
  if (request.method === 'machine/memory-repo') {
    return { method: request.method, params: '[REDACTED MEMORY REPO]' };
  }
  if (
    (request.method !== 'machine/acp-authenticate' &&
      request.method !== 'machine/acp-capabilities-refresh') ||
    typeof request.params !== 'object' ||
    request.params === null
  ) {
    return raw;
  }
  const params = request.params as Record<string, unknown>;
  return {
    ...request,
    params: {
      ...params,
      ...(Object.hasOwn(params, 'env') ? { env: '[REDACTED]' } : {}),
      ...(Object.hasOwn(params, 'authorizationCode') ? { authorizationCode: '[REDACTED]' } : {}),
      ...(Object.hasOwn(params, 'authenticationInput')
        ? { authenticationInput: '[REDACTED]' }
        : {}),
      ...(Object.hasOwn(params, 'authorizationCodeEnvelope')
        ? { authorizationCodeEnvelope: '[REDACTED]' }
        : {}),
      ...(Object.hasOwn(params, 'authenticationInputEnvelope')
        ? { authenticationInputEnvelope: '[REDACTED]' }
        : {}),
    },
  };
};

const delay = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });

const formatRpcStartupError = (error: unknown): string => {
  if (error instanceof Error) {
    return error.stack ?? error.message;
  }
  return String(error);
};

/**
 * Minimal counting semaphore. `acquire()` resolves immediately while slots are
 * free and otherwise waits FIFO until `release()` hands one over. Used to bound
 * how many RPC handlers run concurrently on the request loop.
 */
class Semaphore {
  private available: number;
  private readonly waiters: Array<() => void> = [];

  constructor(max: number) {
    this.available = Math.max(1, Math.floor(max));
  }

  async acquire(): Promise<void> {
    if (this.available > 0) {
      this.available -= 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) {
      // Hand the freed slot straight to the next waiter; `available` stays put.
      next();
      return;
    }
    this.available += 1;
  }
}

const toCodeCollabRpcError = (
  error: unknown
): { code: string; message: string; data?: unknown } | null => {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return null;
  }
  const code = typeof error.code === 'string' ? error.code : undefined;
  if (!code || !CodeCollabV2ErrorCodeSchema.safeParse(code).success) {
    return null;
  }
  const message =
    'message' in error && typeof error.message === 'string' && error.message.trim().length > 0
      ? error.message
      : 'Code Collab operation failed.';
  const data =
    'toRpcError' in error && typeof error.toRpcError === 'function'
      ? error.toRpcError()
      : undefined;
  return {
    code,
    message,
    ...(data === undefined ? {} : { data }),
  };
};

/**
 * Map a thrown handler error onto the File Preview v3 error shape so the client
 * gets a typed `status: 'error'` payload instead of a bare internal error. An
 * unrecognized code stays `transient_io`, and no raw error text is promoted to a
 * structured code.
 */
const toFilePreviewRpcError = (
  error: unknown,
  message: string
): { code: string; message: string; data?: unknown } => {
  const rawCode =
    typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
  const parsed = rawCode ? FilePreviewV3ErrorCodeSchema.safeParse(rawCode) : undefined;
  const code = parsed?.success ? parsed.data : 'transient_io';
  return {
    code,
    message,
    data: filePreviewV3Error(code, { message, retryable: code === 'transient_io' }),
  };
};

const codeCollabOwnerMismatchError = (): Error & {
  code: 'permission_denied';
  toRpcError: () => CodeCollabV2Error;
} => {
  const message = 'Code Collab RPC owner session mismatch.';
  return Object.assign(new Error(message), {
    code: 'permission_denied' as const,
    toRpcError: () => ({
      status: 'error' as const,
      code: 'permission_denied' as const,
      message,
      retryable: false,
    }),
  });
};

type RpcServerDeps = {
  logger: {
    info?: (message: string) => void;
    debug?: (message: string) => void;
    warn: (message: string) => void;
    error?: (message: string) => void;
  };
  workspaceId: WorkspaceId;
  machineId: MachineId;
  streamClient?: LoroStreamsJsonStreamClient;
  now?: () => number;
  rpcVersion?: string;
  retentionSeconds?: number;
  /**
   * Maximum RPC handlers allowed to run concurrently on the request loop.
   * Defaults to {@link DEFAULT_MAX_CONCURRENT_REQUESTS}.
   */
  maxConcurrentRequests?: number;
  /** Ordinary admitted tasks, including queued handlers; foreground pools are reserved. */
  maxPendingRequests?: number;
  /** Required for history writes; retain a refusal until the original request expires. */
  historyRequestRejections?: SessionHistoryRpcRejectionStore;
  controlSorbet?: (operation: SorbetRemoteControlOperation) => Promise<unknown>;
  controlGitHost?: (
    operation: MachineGitHostControlOperation
  ) => Promise<MachineGitHostControlResult>;
  controlBotTriggers?: (
    operation: MachineBotTriggersSealedOperation,
    meta: {
      readonly requestId: string;
      readonly runtimeNonce: string;
      readonly signal: AbortSignal;
    }
  ) => Promise<SessionBotTriggersResponse>;
  controlBotRequests?: (
    operation: MachineBotRequestsSealedOperation,
    meta: {
      readonly requestId: string;
      readonly runtimeNonce: string;
      readonly signal: AbortSignal;
    }
  ) => Promise<SessionBotRequestsResponse>;
  /** Absent in an encrypted workspace, whose signed channel is the only remote route. */
  controlAgentConfig?: (
    operation: AgentConfigControlOperation
  ) => Promise<AgentConfigControlResult>;
  getMachineStatus: (args?: {
    includeDisk?: boolean;
    includeDaemonUpdate?: boolean;
  }) => Promise<MachineStatusResponse>;
  getPreviewControl?: () => Promise<MachinePreviewControlResponse>;
  getAutomationControl?: () => Promise<RemoteAutomationHandshake>;
  controlAutomation?: (args: {
    sessionId: string;
    requesterUserId: string;
    operation: RemoteAutomationOperation;
    proof: RemoteAutomationProof;
    responseKey: RpcSecretPublicKeyV2;
  }) => Promise<RemoteAutomationRpcResult>;
  pingMachine?: (args: { requestId: string }) => Promise<MachinePingResponse>;
  restartMachine?: (args: {
    restoreMachineId?: string;
    requesterUserId: string;
    requestToken: string;
    requestId: string;
  }) => Promise<MachineRestartResponse>;
  upgradeMachine?: (args: {
    requesterUserId: string;
    requestToken: string;
    requestId: string;
    targetVersion?: string;
    upgrade?: ManagedDaemonUpgradeOptions;
  }) => Promise<MachineUpgradeResponse>;
  /** Accepted operations proceed after the ACK succeeds, fails, or reaches its deadline. */
  onMachineLifecycleResponseSettled?: (
    args:
      | { action: 'restart'; response: MachineRestartResponse }
      | { action: 'upgrade'; response: MachineUpgradeResponse }
  ) => void;
  refreshMachineProviderRateLimits?: (
    configId: AgentConfigId
  ) => Promise<MachineProviderRateLimitsRefreshResponse>;
  refreshMachineAcpCapabilities: (args: {
    configId: AgentConfigId;
    force?: boolean;
    readModelOptions?: true;
    onAcpBinaryProgress?: (message: MachineAcpBinaryProgressMessage) => void;
    signal: AbortSignal;
  }) => Promise<MachineAcpCapabilitiesRefreshResponse>;
  authenticateMachineAcp?: (
    args: {
      requestId: string;
      onProgress?: (message: MachineAcpAuthenticationProgressMessage) => void;
    } & (
      | { action: 'start'; configId: AgentConfigId; methodId?: string }
      | { action: 'cancel'; authenticationRequestId: string }
      | {
          action: 'submit-code';
          authenticationRequestId: string;
          authorizationCode: string;
        }
      | {
          action: 'submit-input';
          authenticationRequestId: string;
          interactionId: string;
          authenticationInput: string;
        }
    )
  ) => Promise<MachineAcpAuthenticateResponse>;
  getMachineAcpBinaryStatus?: (args: {
    agentType: string;
    includeRuntimeUpdate?: true;
  }) => Promise<MachineAcpBinaryStatusResponse>;
  installMachineAcpBinary?: (args: {
    agentType: string;
    onAcpBinaryProgress?: (message: MachineAcpBinaryProgressMessage) => void;
  }) => Promise<MachineAcpBinaryInstallResponse>;
  memoryProvider?: (request: MemoryProviderRequest) => Promise<MemoryProviderResponse>;
  memoryRepo?: (
    request: MachineMemoryRepoRequest,
    options?: { readonly signal?: AbortSignal }
  ) => Promise<MachineMemoryRepoResponse>;
  listMachinePiExtensions?: (args: {
    configId?: AgentConfigId;
  }) => Promise<MachinePiExtensionsResponse>;
  submitBugReport?: (args: {
    description: string;
    reporterUserId: string;
    requestToken: string;
    clientLog?: BugReportClientLog;
  }) => Promise<MachineBugReportResponse>;
  cancelSession?: (args: {
    sessionId: SessionId;
    turnId: string;
    subagentTaskId?: string;
    cancelId?: string;
    pauseInbox?: boolean;
  }) => Promise<SessionCancelResponse>;
  getSessionLiveStatus?: (args: {
    sessionId: SessionId;
    includeActivity?: boolean;
    includeActiveTurnId?: boolean;
  }) => Promise<LoroSessionLiveStatusRpcResponse>;
  withdrawSessionInput?: (args: {
    sessionId: SessionId;
    userTurnId: string;
    requesterSessionId: SessionId;
    userId: string;
  }) => Promise<SessionWithdrawInputResponse>;
  steerSession?: (args: {
    sessionId: SessionId;
    expectedTurnId: string;
    userTurnId: string;
    userId: string;
    timestamp: string;
    inputConfig: SessionTurnInputConfig;
  }) => Promise<SessionSteerResponse>;
  controlSessionGoal?: (args: {
    sessionId: SessionId;
    action: SessionGoalAction;
    objective?: string;
    userId: string;
  }) => Promise<SessionGoalResponse>;
  terminateSession?: (args: { sessionId: SessionId }) => Promise<SessionTerminateResponse>;
  forkSession?: (args: SessionForkSpec) => Promise<SessionForkResponse>;
  generateSessionTitle?: (
    args: SessionGenerateTitleSpec,
    options?: { signal?: AbortSignal }
  ) => Promise<SessionGenerateTitleResponse>;
  editAndResendSession?: (
    args: SessionEditAndResendSpec & { inputConfig: SessionTurnInputConfig }
  ) => Promise<SessionEditAndResendResponse>;
  /**
   * Fast-path user-turn dispatch. Must ack-then-execute: validate + stash the
   * payload + wake the dispatch watcher and return immediately; never run the
   * agent turn inside this handler (it would pin a control-lane slot for the
   * turn duration).
   */
  dispatchSessionTurn?: (args: SessionDispatchTurnInput) => Promise<SessionDispatchTurnResponse>;
  /** Encrypted Roost-backed logical history access for remote renderers. */
  /** Ordinary cloud reads need an online, operation-bound control-plane verdict. */
  authorizeSessionHistoryRead?: (args: {
    sessionId: SessionId;
    readProof?: string;
  }) => Promise<boolean>;
  authorizeSessionHistoryWrite?: (args: {
    sessionId: SessionId;
    writeProof?: string;
    requestId: string;
    operation: SessionHistoryWriteOperation;
    payload: Record<string, unknown>;
  }) => Promise<{ expiresAt: number } | null>;
  readSessionHistory?: (args: {
    sessionId: SessionId;
    query: SessionHistoryReadQuery;
    signal?: AbortSignal;
  }) => Promise<SessionHistoryReadResponse>;
  subscribeSessionHistory?: (args: {
    sessionId: SessionId;
    subscriber: string;
    subscription: SessionHistorySubscription;
    signal: AbortSignal;
    admit: () => Promise<void>;
    publish: (publication: SessionHistoryPublication, signal: AbortSignal) => Promise<void>;
  }) => Promise<void>;
  writeSessionHistory?: (args: {
    sessionId: SessionId;
    operation: SessionHistoryWriteOperation;
    payload: Record<string, unknown>;
  }) => Promise<SessionHistoryWriteResponse>;
  resolveSessionHistoryOwnerSessionId?: (
    sessionId: SessionId,
    options: { signal: AbortSignal }
  ) => Promise<SessionId>;
  serveCollabRead?: (
    request: Extract<LoroStreamsRpcRequest, { method: CodeCollabV3RemoteMethod }>,
    signal: AbortSignal
  ) => Promise<{ result: unknown; beforeSend: () => Promise<void> } | null>;
  openCodeCollabText?: (args: CodeCollabV2OpenTextRequest) => Promise<CodeCollabV2OpenTextOk>;
  resolveCodeCollabOwnerSessionId?: (sessionId: SessionId) => Promise<SessionId>;
  /** File Preview v3 — a plain read; must not activate Code Collab. */
  previewFile?: (args: FilePreviewV3Request) => Promise<FilePreviewV3Response>;
  downloadFileChunk?: (args: FileDownloadRequest) => Promise<FileDownloadResponse>;
  /** `file/list-dir`: one folder of the session's own workspace; a plain read like previewFile. */
  listSessionDirectory?: (
    args: SessionDirectoryListRequest
  ) => Promise<SessionDirectoryListResponse>;
  refreshCodeCollabText?: (
    args: CodeCollabV2RefreshTextRequest
  ) => Promise<CodeCollabV2RefreshTextResponse>;
  saveCodeCollabText?: (args: CodeCollabV2SaveTextRequest) => Promise<CodeCollabV2SaveTextResponse>;
  openCodeCollabDiffManifest?: (
    args: CodeCollabOpenDiffManifestRequest,
    context: CodeCollabDiffReadContext
  ) => Promise<CodeCollabOpenDiffManifestResponse>;
  readCodeCollabBlob?: (
    args: CodeCollabReadBlobRequest,
    context: CodeCollabDiffReadContext
  ) => Promise<CodeCollabReadBlobResponse>;
  openCodeCollabCurrentDiff?: (
    args: CodeCollabV2OpenCurrentDiffRequest
  ) => Promise<CodeCollabV2OpenCurrentDiffResponse>;
  openCodeCollabAllChangesDiff?: (
    args: CodeCollabV2OpenAllChangesDiffRequest
  ) => Promise<CodeCollabV2OpenAllChangesDiffResponse>;
  openCodeCollabTurnDiff?: (
    args: CodeCollabV2OpenTurnDiffRequest
  ) => Promise<CodeCollabV2OpenTurnDiffResponse>;
  initCodeCollabDirectory?: (
    args: CodeCollabV2InitDirectoryRequest
  ) => Promise<CodeCollabV2InitDirectoryOk>;
  searchCodeCollabFiles?: (
    args: CodeCollabV2SearchFilesRequest
  ) => Promise<CodeCollabV2SearchFilesOk>;
  listCodeCollabDirectory?: (args: CodeCollabV2ListDirRequest) => Promise<CodeCollabV2ListDirOk>;
  checkCodeCollabPaths?: (args: CodeCollabV2CheckPathsRequest) => Promise<CodeCollabV2CheckPathsOk>;
  getCodeCollabLspDefinition?: (args: {
    sessionId: SessionId;
    path: string;
    rootId?: string;
    line?: number;
    character?: number;
  }) => Promise<CodeCollabV2LspUnsupported>;
  getCodeCollabLspReferences?: (args: {
    sessionId: SessionId;
    path: string;
    rootId?: string;
    line?: number;
    character?: number;
  }) => Promise<CodeCollabV2LspUnsupported>;
  controlIosSimulator?: (
    args: IosSimulatorRequest & { proof: PreviewControlProof; responseKey: RpcSecretPublicKeyV2 }
  ) => Promise<IosSimulatorResponse>;
  controlAndroidEmulator?: (
    args: AndroidEmulatorRequest & {
      proof: PreviewControlProof;
      responseKey: RpcSecretPublicKeyV2;
    }
  ) => Promise<AndroidEmulatorResponse>;
  getSessionPreviewStatus?: (args: {
    sessionId: SessionId;
    requestedByUserId: string;
    proof?: PreviewControlProof;
    renewEndpointId?: string;
  }) => Promise<import('@lody/shared').SessionPreviewStatusResponse>;
  createSessionPreview?: (args: {
    sessionId: SessionId;
    requestedByUserId: string;
    proof?: PreviewControlProof;
    target: PreviewTarget;
    approval: PreviewTargetApproval;
    restart?: boolean;
  }) => Promise<SessionPreviewCreateResponse>;
  revokeSessionPreview?: (args: {
    sessionId: SessionId;
    requestedByUserId: string;
    proof?: PreviewControlProof;
    reason?: string;
    stopProcess?: boolean;
  }) => Promise<SessionPreviewRevokeResponse>;
  probeLocalProjectMember?: (args: {
    localProjectId: LocalProjectId;
    requestedByUserId: string;
  }) => Promise<ProjectProbeLocalMemberResult>;
  getLocalProjectGitState?: (args: {
    localProjectId: LocalProjectId;
    requestedByUserId: string;
  }) => Promise<LocalProjectGitStateRpcResponse>;
  listLocalProjectBranches?: (args: {
    localProjectId: LocalProjectId;
    requestedByUserId: string;
    query?: string;
    limit?: number;
    cursor?: string;
  }) => Promise<LocalProjectListBranchesRpcResponse>;
  dispatchLocalProjectControl?: (
    request: LocalProjectControlRequest
  ) => Promise<LocalProjectControlResponse>;
  /**
   * Invoked when the request loop hits a non-retriable auth failure
   * (401/403 from the Loro Streams token endpoint). Consumers should use
   * this to shut down the process instead of letting the loop spin on
   * a revoked credential.
   */
  onFatalAuthFailure?: (error: LoroStreamsTokenAuthError) => void;
};

/** Served by their ordinary handler after the receiver's authorization and claim. */
export const ENCRYPTED_ORDINARY_HANDLER_WRITES = [
  'local-project/control',
  'machine/acp-binary-install',
  'machine/provider-rate-limits-refresh',
] as const;
const isEncryptedOrdinaryHandlerMethod = (method: string, params: unknown): boolean =>
  isE2eeReadQuery(method, params) ||
  (ENCRYPTED_ORDINARY_HANDLER_WRITES as readonly string[]).includes(method);

export class LoroStreamsMachineRpcServer {
  private readonly requestStreamId: string;
  private readonly requestState: LoroJsonStreamState = {
    nextOffset: LORO_JSON_STREAM_START_OFFSET,
  };
  private readonly stopController = new AbortController();
  private readonly requestConcurrency: Semaphore;
  private readonly historyWriteConcurrency = new Semaphore(4);
  private readonly overloadConcurrency = new Semaphore(4);
  private readonly ordinaryTasks = new Set<Promise<void>>();
  private readonly historySubscriptionConcurrency = new Semaphore(128);
  private readonly historySubscriptionTasks = new Set<Promise<void>>();
  private readonly historyWriteTasks = new Set<Promise<void>>();
  private readonly controlTasks = new Set<Promise<void>>();
  private readonly overloadTasks = new Set<Promise<void>>();
  private readonly controlConcurrency = new Semaphore(DEFAULT_MAX_CONCURRENT_CONTROL_REQUESTS);
  private readonly inFlightRequests = new Set<Promise<void>>();
  private readonly historyRequests = new Map<string, { identity: string; task: Promise<void> }>();
  private readonly acpAuthorizationCodeRecipients = new Map<string, RpcSecretRecipient>();
  private readonly sealedControlRecipients = new Map<
    string,
    { recipient: RpcSecretRecipient; nonce: string; expiresAt: number }
  >();
  private readonly agentConfigExchanges?: AgentConfigExchanges;
  private readonly acpCapabilitiesRefreshControllers = new Map<string, AbortController>();
  private requestLoopFailure: {
    message: string;
    count: number;
    firstSeenAt: number;
    lastSeenAt: number;
    lastWarnedAt: number;
  } | null = null;
  private requestLoopRateLimitStreak = 0;
  private loopPromise: Promise<void> | null = null;
  private stopped = false;

  constructor(private readonly deps: RpcServerDeps) {
    this.requestStreamId = getLoroMachineRpcRequestStreamId(deps.workspaceId, deps.machineId);
    this.requestConcurrency = new Semaphore(
      deps.maxConcurrentRequests ?? DEFAULT_MAX_CONCURRENT_REQUESTS
    );
    if (deps.controlAgentConfig)
      this.agentConfigExchanges = new AgentConfigExchanges({
        workspaceId: deps.workspaceId,
        machineId: deps.machineId,
        now: () => this.now(),
        control: deps.controlAgentConfig,
      });
  }

  async start(): Promise<void> {
    if (this.loopPromise) {
      this.deps.logger.debug?.(
        `[rpc-server:${this.deps.machineId}] request listener already running on ${this.requestStreamId}`
      );
      return;
    }

    const retention = this.deps.retentionSeconds ?? LORO_STREAMS_RPC_RETENTION_SECONDS;
    const startedAt = Date.now();
    this.deps.logger.info?.(
      `[rpc-server:${this.deps.machineId}] ensuring request stream ${this.requestStreamId} for workspace ${this.deps.workspaceId} (retentionSeconds=${retention})`
    );
    try {
      await this.streamClient.ensureJsonStream(this.requestStreamId, retention);
    } catch (error) {
      const elapsedMs = Date.now() - startedAt;
      const logError = this.deps.logger.error ?? this.deps.logger.warn;
      logError(
        `[rpc-server:${this.deps.machineId}] failed to ensure request stream ${this.requestStreamId} for workspace ${this.deps.workspaceId} after ${elapsedMs}ms: ${formatRpcStartupError(error)}`
      );
      throw error;
    }

    this.loopPromise = this.runLoop();
    const elapsedMs = Date.now() - startedAt;
    this.deps.logger.info?.(
      `[rpc-server:${this.deps.machineId}] listening on request stream ${this.requestStreamId} for workspace ${this.deps.workspaceId} (ensureElapsedMs=${elapsedMs})`
    );
  }

  stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    for (const recipient of this.acpAuthorizationCodeRecipients.values()) recipient.dispose();
    this.acpAuthorizationCodeRecipients.clear();
    for (const entry of this.sealedControlRecipients.values()) entry.recipient.dispose();
    this.sealedControlRecipients.clear();
    this.agentConfigExchanges?.close();
    for (const controller of this.acpCapabilitiesRefreshControllers.values()) {
      controller.abort();
    }
    this.acpCapabilitiesRefreshControllers.clear();
    this.stopController.abort();
  }

  private async handleSealedControlRequest<M extends SealedControlRpcMethod, TOp, TRes>(args: {
    method: M;
    label: string;
    params:
      | { action: 'prepare'; requestId: string; rpcSecretVersion?: 2 }
      | {
          action: 'execute';
          requestId: string;
          runtimeNonce: string;
          operationEnvelope: Parameters<RpcSecretRecipient['decrypt']>[0];
          responseKey: Parameters<typeof encryptRpcSecret>[0];
        };
    parseOperation: (raw: unknown) => TOp;
    execute: (
      operation: TOp,
      meta: {
        readonly requestId: string;
        readonly runtimeNonce: string;
        readonly signal: AbortSignal;
      }
    ) => Promise<TRes>;
    signal?: AbortSignal;
    requestEnvelopeSchema?: Parameters<RpcSecretRecipient['decrypt']>[2];
    responseEnvelopeSchema?: Parameters<typeof encryptRpcSecret>[3];
  }): Promise<SealedControlRpcResponseMap[M]> {
    const {
      method,
      label,
      params,
      parseOperation,
      execute,
      signal = this.stopController.signal,
      requestEnvelopeSchema,
      responseEnvelopeSchema,
    } = args;
    const responseType = `${method}_response` as `${M}_response`;
    const recipientKey = `${method}:${params.requestId}`;
    if (params.action === 'prepare') {
      for (const [id, entry] of this.sealedControlRecipients) {
        if (entry.expiresAt <= this.now()) {
          entry.recipient.dispose();
          this.sealedControlRecipients.delete(id);
        }
      }
      if (
        this.sealedControlRecipients.size >= 256 ||
        this.sealedControlRecipients.has(recipientKey)
      ) {
        throw new Error(`${label} remote request could not be prepared.`);
      }
      requireRpcSecretRequestVersion(params.rpcSecretVersion);
      const recipient = await createRpcSecretRecipient();
      if (this.stopped) {
        recipient.dispose();
        throw new Error('RPC server stopped.');
      }
      const runtimeNonce = crypto.randomUUID();
      const expiresAt = this.now() + 60_000;
      this.sealedControlRecipients.set(recipientKey, { recipient, nonce: runtimeNonce, expiresAt });
      return {
        type: responseType,
        machineId: this.deps.machineId,
        success: true,
        action: 'prepare',
        requestId: params.requestId,
        runtimeNonce,
        operationPublicKey: recipient.publicKey,
        expiresAt,
      } as SealedControlRpcResponseMap[M];
    }

    const pending = this.sealedControlRecipients.get(recipientKey);
    this.sealedControlRecipients.delete(recipientKey);
    if (!pending || pending.expiresAt < this.now() || pending.nonce !== params.runtimeNonce) {
      pending?.recipient.dispose();
      throw new Error(`${label} remote request expired.`);
    }
    const context = JSON.stringify([
      method,
      this.deps.workspaceId,
      this.deps.machineId,
      params.requestId,
      params.runtimeNonce,
    ]);
    let plaintext: string;
    try {
      plaintext = await pending.recipient.decrypt(
        params.operationEnvelope,
        context,
        requestEnvelopeSchema
      );
    } finally {
      pending.recipient.dispose();
    }
    const operation = parseOperation(JSON.parse(plaintext));
    const result = await execute(operation, {
      requestId: params.requestId,
      runtimeNonce: params.runtimeNonce,
      signal,
    });
    const resultEnvelope = await encryptRpcSecret(
      params.responseKey,
      JSON.stringify({ result }),
      context,
      responseEnvelopeSchema
    );
    return {
      type: responseType,
      machineId: this.deps.machineId,
      success: true,
      action: 'execute',
      requestId: params.requestId,
      runtimeNonce: params.runtimeNonce,
      resultEnvelope,
    } as SealedControlRpcResponseMap[M];
  }

  private async runLoop(): Promise<void> {
    while (!this.stopped) {
      try {
        await this.streamClient.readJsonLive(
          this.requestStreamId,
          this.requestState,
          async (batch) => {
            await this.handleRequestBatch(batch);
          },
          { signal: this.stopController.signal }
        );
        this.logRequestLoopRecovered();
      } catch (error) {
        if (this.stopped) {
          return;
        }

        if (error instanceof LoroStreamsTokenAuthError) {
          const logError = this.deps.logger.error ?? this.deps.logger.warn;
          logError(
            `[rpc-server:${this.deps.machineId}] Loro Streams token rejected (status=${error.status}); the CLI token is invalid or has been revoked. Stopping request loop.`
          );
          // A full stop also aborts handlers and capability work in flight.
          this.stop();
          this.deps.onFatalAuthFailure?.(error);
          return;
        }

        let failure: unknown = error;
        const recovery =
          error instanceof LoroStreamsGatewayError ? classifyJsonStreamReadFailure(error) : 'none';
        if (recovery === 'recreate_and_reset') {
          this.deps.logger.warn(
            `[rpc-server:${this.deps.machineId}] request stream returned 404; recreating ${this.requestStreamId}`
          );
          try {
            await this.streamClient.ensureJsonStream(
              this.requestStreamId,
              this.deps.retentionSeconds ?? LORO_STREAMS_RPC_RETENTION_SECONDS
            );
            resetJsonStreamReadState(this.requestState);
            continue;
          } catch (ensureError) {
            // Retry like any other loop error; never let it end the listener.
            failure = ensureError;
          }
        } else if (recovery === 'reset_offset') {
          resetJsonStreamReadState(this.requestState);
          continue;
        }

        const message = failure instanceof Error ? failure.message : String(failure);
        const isRateLimited = isRateLimitedGatewayError(failure, message);
        if (!isRateLimited) this.requestLoopRateLimitStreak = 0;
        const retryDelayMs = isRateLimited
          ? Math.min(
              REQUEST_LOOP_RATE_LIMIT_MAX_DELAY_MS,
              REQUEST_LOOP_RATE_LIMIT_INITIAL_DELAY_MS *
                2 ** Math.min(this.requestLoopRateLimitStreak++, 5)
            )
          : REQUEST_LOOP_RETRY_DELAY_MS;
        this.logRequestLoopError(message, retryDelayMs);
        await delay(retryDelayMs, this.stopController.signal);
      }
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private logRequestLoopRecovered(): void {
    this.requestLoopRateLimitStreak = 0;
    const failure = this.requestLoopFailure;
    if (!failure) {
      return;
    }
    const now = this.now();
    this.requestLoopFailure = null;
    this.deps.logger.info?.(
      `[rpc-server:${this.deps.machineId}] request loop recovered after ${
        now - failure.firstSeenAt
      }ms (consecutiveFailures=${failure.count} lastError=${failure.message})`
    );
  }

  private logRequestLoopError(message: string, nextRetryMs: number): void {
    const now = this.now();
    const previous = this.requestLoopFailure;

    if (!previous || previous.message !== message) {
      this.requestLoopFailure = {
        message,
        count: 1,
        firstSeenAt: now,
        lastSeenAt: now,
        lastWarnedAt: now,
      };
      this.deps.logger.warn(
        `[rpc-server:${this.deps.machineId}] request loop error: ${message} (consecutiveFailures=1 nextRetryMs=${nextRetryMs})`
      );
      return;
    }

    previous.count += 1;
    previous.lastSeenAt = now;
    if (now - previous.lastWarnedAt < REQUEST_LOOP_REPEAT_WARN_INTERVAL_MS) {
      return;
    }

    previous.lastWarnedAt = now;
    this.deps.logger.warn(
      `[rpc-server:${this.deps.machineId}] request loop error repeated: ${message} (consecutiveFailures=${previous.count} firstSeenMsAgo=${
        now - previous.firstSeenAt
      } nextRetryMs=${nextRetryMs})`
    );
  }

  private async handleRequestBatch(batch: {
    messageByteLengths?: readonly number[];
    messages: unknown[];
    nextOffset?: string;
    cursor?: string;
    upToDate: boolean;
  }): Promise<void> {
    this.requestState.nextOffset = batch.nextOffset ?? this.requestState.nextOffset;
    this.requestState.cursor = batch.cursor;

    // Inspect foreground requests before admitting background work from this
    // batch. Handler permits are acquired inside tracked tasks, not at intake.
    // A separate history-write pool keeps immutable input acceptance independent
    // of background reads; owner writers still serialize their own mutations.
    const classifyPriority = (raw: unknown) =>
      this.isControlRequest(raw)
        ? 0
        : this.isHistoryWrite(raw)
          ? 1
          : raw &&
              typeof raw === 'object' &&
              'method' in raw &&
              raw.method === 'session/history-subscribe'
            ? 3
            : 2;
    const ordered = batch.messages
      .map((raw, index) => ({ raw, index, priority: classifyPriority(raw) }))
      .sort((left, right) => left.priority - right.priority || left.index - right.index);
    const limit = Math.max(
      this.deps.maxConcurrentRequests ?? DEFAULT_MAX_CONCURRENT_REQUESTS,
      this.deps.maxPendingRequests ?? 128
    );
    for (const { raw, priority, index } of ordered) {
      if (
        raw &&
        typeof raw === 'object' &&
        'method' in raw &&
        typeof raw.method === 'string' &&
        isCodeCollabV3RemoteMethod(raw.method) &&
        (raw.method === 'code-collab/v3-save' ||
          !this.deps.serveCollabRead ||
          (batch.messageByteLengths?.[index] ?? measureCodeCollabV3MessageBytes(raw)) >
            CODE_COLLAB_V3_MAX_MESSAGE_BYTES)
      )
        continue;
      if (this.stopped) return;
      const tasks =
        priority === 0
          ? this.controlTasks
          : priority === 1
            ? this.historyWriteTasks
            : priority === 3
              ? this.historySubscriptionTasks
              : this.ordinaryTasks;
      if (priority >= 2 && tasks.size >= (priority === 3 ? 128 : limit)) {
        // Shed unstarted ordinary work rather than blocking intake of a later
        // human send. Busy replies have their own bounded ownership too.
        if (this.overloadTasks.size < 128) {
          const task = this.rejectOrdinaryOverload(raw);
          this.trackRequestTask(task, this.overloadTasks);
        } else {
          this.deps.logger.warn(
            `[rpc-server:${this.deps.machineId}] ordinary request and busy-response capacity exhausted`
          );
        }
        continue;
      }
      if (priority < 2)
        while (!this.stopped && tasks.size >= 128) {
          let stop!: () => void;
          const stopped = new Promise<void>((resolve) => {
            stop = resolve;
          });
          this.stopController.signal.addEventListener('abort', stop, { once: true });
          try {
            await Promise.race([...tasks, stopped]);
          } finally {
            this.stopController.signal.removeEventListener('abort', stop);
          }
        }
      if (this.stopped) return;
      const lane =
        priority === 0
          ? this.controlConcurrency
          : priority === 1
            ? this.historyWriteConcurrency
            : priority === 3
              ? this.historySubscriptionConcurrency
              : this.requestConcurrency;
      this.trackRequestTask(this.runRequestTask(raw, lane), tasks);
    }
  }

  private trackRequestTask(task: Promise<void>, tasks: Set<Promise<void>>): void {
    tasks.add(task);
    this.inFlightRequests.add(task);
    void task.finally(() => {
      tasks.delete(task);
      this.inFlightRequests.delete(task);
    });
  }

  private async rejectOrdinaryOverload(raw: unknown): Promise<void> {
    await this.overloadConcurrency.acquire();
    try {
      if (this.stopped) return;
      const parsed = LoroStreamsRpcRequestSchema.safeParse(raw);
      if (!parsed.success) return;
      const request = parsed.data;
      if (isCodeCollabV3RemoteMethod(request.method)) return;
      if (
        request.workspaceId !== this.deps.workspaceId ||
        request.machineId !== this.deps.machineId ||
        request.expiresAt <= this.now()
      )
        return;
      await this.appendErrorResponse(request.replyTo, request.id, request.method, {
        code: 'rpc_request_capacity_exceeded',
        message: 'The machine request queue is full.',
      });
    } catch (error) {
      this.deps.logger.warn(
        `[rpc-server:${this.deps.machineId}] failed to return request capacity refusal: ${formatRpcStartupError(error)}`
      );
    } finally {
      this.overloadConcurrency.release();
    }
  }

  private isHistoryWrite(raw: unknown): boolean {
    return (
      typeof raw === 'object' &&
      raw !== null &&
      'method' in raw &&
      raw.method === 'session/history-write'
    );
  }

  private isControlRequest(raw: unknown): boolean {
    if (typeof raw !== 'object' || raw === null) {
      return false;
    }
    const request = raw as { method?: unknown; params?: unknown };
    if (typeof request.method !== 'string') return false;
    if (CONTROL_METHODS.has(request.method)) return true;
    if (
      request.method !== 'machine/acp-authenticate' ||
      typeof request.params !== 'object' ||
      request.params === null
    ) {
      return false;
    }
    const action = (request.params as { action?: unknown }).action;
    return action === 'cancel' || action === 'submit-code' || action === 'submit-input';
  }

  private async runRequestTask(raw: unknown, lane: Semaphore): Promise<void> {
    await lane.acquire();
    if (this.stopped) {
      lane.release();
      return;
    }
    try {
      await this.handleRawRequest(raw);
    } catch (error) {
      // handleRawRequest is self-contained — it appends an error response when a
      // handler throws — but the error-append itself can still reject if the
      // response-stream POST keeps failing after retries. Swallow it here so one
      // failed response cannot crash the shared request loop or surface as an
      // unhandled rejection.
      const message = error instanceof Error ? error.message : String(error);
      this.deps.logger.warn(
        `[rpc-server:${this.deps.machineId}] failed to process request: ${message}`
      );
    } finally {
      lane.release();
    }
  }

  private async handleRawRequest(raw: unknown): Promise<void> {
    const parsed = LoroStreamsRpcRequestSchema.safeParse(raw);
    if (!parsed.success) {
      if (
        raw &&
        typeof raw === 'object' &&
        'method' in raw &&
        typeof raw.method === 'string' &&
        isCodeCollabV3RemoteMethod(raw.method)
      )
        return;
      this.deps.logger.warn(
        `[rpc-server:${this.deps.machineId}] ignored invalid RPC request: issues=${JSON.stringify(
          parsed.error.issues
        )} raw=${JSON.stringify(redactRpcRequestForLog(raw))}`
      );
      return;
    }

    const request = parsed.data;
    if (
      request.machineId !== this.deps.machineId ||
      request.workspaceId !== this.deps.workspaceId
    ) {
      return;
    }

    const now = this.deps.now?.() ?? Date.now();
    if (request.expiresAt <= now) {
      return;
    }

    if (request.rpcVersion !== (this.deps.rpcVersion ?? LORO_STREAMS_RPC_VERSION)) {
      if (isCodeCollabV3RemoteMethod(request.method)) return;
      await this.appendErrorResponse(request.replyTo, request.id, request.method, {
        code: LORO_STREAMS_RPC_ERROR_CODES.rpcVersionMismatch,
        message: `Expected rpcVersion=${this.deps.rpcVersion ?? LORO_STREAMS_RPC_VERSION}, got ${request.rpcVersion}`,
      });
      return;
    }

    // Ordinary stream ingress only. Never send a bootstrap-key response or an unsigned error.
    if (request.method === 'code-collab/v3-save') return;
    if (
      request.method === 'code-collab/v3-read' ||
      request.method === 'code-collab/v3-query' ||
      request.method === 'code-collab/v3-diff' ||
      request.method === 'code-collab/v3-diff-read'
    ) {
      try {
        const response = await this.deps.serveCollabRead?.(request, this.stopController.signal);
        if (!response) return;
        const payload = {
          jsonrpc: JSON_RPC_VERSION,
          id: request.id,
          method: request.method,
          rpcVersion: request.rpcVersion,
          machineId: request.machineId,
          result: response.result,
        };
        if (measureCodeCollabV3MessageBytes(payload) <= CODE_COLLAB_V3_MAX_MESSAGE_BYTES)
          await this.appendResponse(request.replyTo, payload, response.beforeSend);
      } catch {
        /* Unauthenticated, expired and failed reads have no safe error channel. */
      }
      return;
    }
    if (!isHistoryRequest(request)) return await this.handleRequest(request);
    const identity = JSON.stringify(request);
    const existing = this.historyRequests.get(request.id);
    if (existing) {
      if (existing.identity !== identity) {
        await this.appendErrorResponse(request.replyTo, request.id, request.method, {
          code: 'rpc_request_identity_mismatch',
          message: 'RPC request ID was reused with different parameters.',
        });
        return;
      }
      return await existing.task;
    }
    const task = this.handleRequest(request);
    this.historyRequests.set(request.id, { identity, task });
    try {
      await task;
    } finally {
      this.historyRequests.delete(request.id);
    }
  }

  /** The shared feature channel carries one LocalMachineRpc DTO. Keep the
   * ordinary RPC's inner owner envelope inside this compatibility boundary. */
  async readFeatureQuery(
    raw: LocalMachineRpcRequest,
    context: {
      requestId: string;
      expiresAt: number;
      signal: AbortSignal;
      authority?: { isCurrent: () => boolean; signal: AbortSignal };
    }
  ): Promise<LocalMachineRpcResponse> {
    const input = LocalMachineRpcRequestSchema.parse(raw);
    if (
      input.workspaceId !== this.deps.workspaceId ||
      input.machineId !== this.deps.machineId ||
      !isEncryptedOrdinaryHandlerMethod(input.method, input.params)
    )
      throw new Error('e2ee_query_method');
    let owner: string | undefined;
    let params: unknown = input.params;
    if (isOwnerScopedEncryptedRpcMethod(input.method)) {
      if (!('sessionId' in input.params) || typeof input.params.sessionId !== 'string')
        throw new Error('e2ee_query_owner');
      owner =
        input.ownerSessionId ??
        (await this.deps.resolveCodeCollabOwnerSessionId?.(input.params.sessionId as SessionId));
      if (!owner) throw new Error('e2ee_query_owner');
      params = await encryptCodeCollabV2RpcPayload(owner, params);
    }
    const outcome = await this.serveNative(
      { queryId: context.requestId, method: input.method, params },
      context.expiresAt,
      context.signal,
      context.authority
    );
    if (outcome.error)
      return LocalMachineRpcResponseSchema.parse({
        ok: false,
        error: outcome.error.message,
        code: outcome.error.code,
        ...(outcome.error.data === undefined
          ? {}
          : {
              data: owner
                ? await decryptCodeCollabV2RpcPayload(
                    CodeCollabV2RpcContentEnvelopeSchema.parse(outcome.error.data),
                    owner
                  )
                : outcome.error.data,
            }),
      });
    return LocalMachineRpcResponseSchema.parse({
      ok: true,
      result: owner
        ? await decryptCodeCollabV2RpcPayload(
            CodeCollabV2RpcContentEnvelopeSchema.parse(outcome.result),
            owner
          )
        : outcome.result,
    });
  }

  /** Authenticated native read entry; it cannot start the ordinary network listener. */
  async readQuery(
    input: E2eeQueryInput,
    expiresAt: number,
    signal: AbortSignal,
    historyAuthority?: { isCurrent: () => boolean; signal: AbortSignal }
  ): Promise<E2eeQueryResult> {
    if (!isE2eeReadQuery(input.method, input.params)) throw new Error('e2ee_query_method');
    return this.serveNative(input, expiresAt, signal, historyAuthority);
  }

  private async serveNative(
    input: { queryId: string; method: string; params: unknown },
    expiresAt: number,
    signal: AbortSignal,
    historyAuthority?: { isCurrent: () => boolean; signal: AbortSignal }
  ): Promise<E2eeQueryResult> {
    const request = LoroStreamsRpcRequestSchema.parse({
      jsonrpc: '2.0',
      id: input.queryId,
      rpcVersion: '1',
      machineId: this.deps.machineId,
      workspaceId: this.deps.workspaceId,
      replyTo: 'native-query',
      sentAt: 0,
      expiresAt,
      method: input.method,
      params: input.params,
    });
    let result: E2eeQueryResult | undefined;
    await this.handleRequest(
      request,
      async (payload) => {
        const response = LoroStreamsRpcResponseSchema.parse(payload);
        result = response.error
          ? {
              error: {
                code: response.error.code,
                message: 'Encrypted machine query failed.',
                ...(response.error.data === undefined ? {} : { data: response.error.data }),
              },
            }
          : { result: response.result };
      },
      signal,
      true,
      historyAuthority
    );
    return (
      result ?? {
        error: { code: 'e2ee_query_expired', message: 'Query expired or was cancelled.' },
      }
    );
  }

  private get streamClient(): LoroStreamsJsonStreamClient {
    if (!this.deps.streamClient) throw new Error('Network RPC unavailable');
    return this.deps.streamClient;
  }

  private async handleRequest(
    request: LoroStreamsRpcRequest,
    reply?: (payload: unknown) => Promise<void>,
    signal = this.stopController.signal,
    authenticatedNativeRead = false,
    historyAuthority?: { isCurrent: () => boolean; signal: AbortSignal }
  ): Promise<void> {
    const appendResultResponse = (
      replyTo: string,
      requestId: string,
      method: LoroStreamsRpcMethod,
      result: Parameters<LoroStreamsMachineRpcServer['appendResultResponse']>[3],
      options?: Parameters<LoroStreamsMachineRpcServer['appendResultResponse']>[4]
    ) => this.appendResultResponse(replyTo, requestId, method, result, options, reply);
    const appendErrorResponse = (
      replyTo: string,
      requestId: string,
      method: LoroStreamsRpcMethod,
      error: Parameters<LoroStreamsMachineRpcServer['appendErrorResponse']>[3],
      options?: Parameters<LoroStreamsMachineRpcServer['appendErrorResponse']>[4]
    ) => this.appendErrorResponse(replyTo, requestId, method, error, options, reply);
    let codeCollabOwnerSessionId: string | undefined;
    let historyOperationStarted = false;
    let replayedRejection = false;
    try {
      if (isHistoryRequest(request)) {
        if (request.method === 'session/history-write' && !this.deps.historyRequestRejections) {
          throw new LoroStreamsRpcHandlerError(
            'session_history_request_state_unavailable',
            'This machine cannot durably track rejected history requests.'
          );
        }
        let rejection: SessionHistoryRpcRejection | null | undefined;
        try {
          rejection = await this.deps.historyRequestRejections?.get(request);
        } catch (cause) {
          if (cause instanceof LoroStreamsRpcHandlerError) throw cause;
          const failure = new LoroStreamsRpcHandlerError(
            'session_history_request_state_unavailable',
            'Session history request state is unavailable on the target machine.'
          );
          failure.cause = cause;
          throw failure;
        }
        if (rejection) {
          replayedRejection = true;
          throw new LoroStreamsRpcHandlerError(rejection.code, rejection.message, {
            replayedRejection: 'true',
          });
        }
      }
      switch (request.method) {
        case 'machine/sorbet-control': {
          if (!this.deps.controlSorbet) throw new Error('Sorbet remote control unavailable.');
          const response = await this.handleSealedControlRequest({
            method: 'machine/sorbet-control',
            label: 'Sorbet',
            params: request.params,
            parseOperation: (raw) => SorbetRemoteControlOperationSchema.parse(raw),
            execute: this.deps.controlSorbet,
            responseEnvelopeSchema: SorbetRemoteResultEnvelopeSchema,
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'machine/git-host-control': {
          if (!this.deps.controlGitHost) throw new Error('Git host remote control unavailable.');
          const response = await this.handleSealedControlRequest({
            method: 'machine/git-host-control',
            label: 'Git host',
            params: request.params,
            parseOperation: (raw) => MachineGitHostControlOperationSchema.parse(raw),
            execute: this.deps.controlGitHost,
            requestEnvelopeSchema: MachineGitHostRequestSecretEnvelopeSchema,
            responseEnvelopeSchema: MachineGitHostResultSecretEnvelopeSchema,
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'machine/bot-triggers': {
          if (!this.deps.controlBotTriggers) {
            throw new Error('Bot trigger remote control unavailable.');
          }
          const response = await this.handleSealedControlRequest({
            method: 'machine/bot-triggers',
            label: 'Bot connectors',
            params: request.params,
            parseOperation: (raw) => MachineBotTriggersSealedOperationSchema.parse(raw),
            execute: this.deps.controlBotTriggers,
            signal,
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'machine/bot-requests': {
          if (!this.deps.controlBotRequests) {
            throw new Error('Bot request remote control unavailable.');
          }
          const response = await this.handleSealedControlRequest({
            method: 'machine/bot-requests',
            label: 'Bot requests',
            params: request.params,
            parseOperation: (raw) => MachineBotRequestsSealedOperationSchema.parse(raw),
            execute: this.deps.controlBotRequests,
            signal,
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'machine/agent-config': {
          if (!this.agentConfigExchanges) throw new Error('Agent configuration is unavailable.');
          const response = await this.agentConfigExchanges
            .handle(request.params, { requesterDevice: '', isCurrent: () => !this.stopped })
            .catch(() => {
              throw new Error('Agent configuration request failed.');
            });
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'machine/status': {
          const response = await this.deps.getMachineStatus(request.params);
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'machine/preview-control': {
          if (!this.deps.getPreviewControl) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Preview control is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.getPreviewControl();
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'machine/automation-control': {
          if (!this.deps.getAutomationControl) throw new Error('Automation control unavailable');
          const response = await this.deps.getAutomationControl();
          await this.appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'session/automation-control': {
          if (!this.deps.controlAutomation) throw new Error('Automation control unavailable');
          const decoded = await this.decryptCodeCollabV2RequestParams(request.params);
          codeCollabOwnerSessionId = decoded.ownerSessionId;
          const params = LoroSessionAutomationControlPayloadSchema.parse(decoded.payload);
          if (decoded.ownerSessionId !== params.sessionId)
            throw new Error('Automation Session mismatch');
          const response = await this.deps.controlAutomation(params);
          const result: RemoteAutomationEncryptedResponse = {
            type: 'session/automation-control_encrypted',
            payload: await encryptRpcSecret(
              params.responseKey,
              JSON.stringify(response),
              getAutomationResponseSecretContext({
                workspaceId: this.deps.workspaceId,
                machineId: this.deps.machineId,
                sessionId: params.sessionId,
                requestId: params.proof.requestId,
              }),
              remoteAutomationSecretEnvelopeSchema
            ),
          };
          await this.appendResultResponse(request.replyTo, request.id, request.method, result, {
            codeCollabOwnerSessionId,
          });
          return;
        }
        case 'machine/ping': {
          if (!this.deps.pingMachine) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Machine ping is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.pingMachine({
            requestId: request.params.requestId,
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'machine/restart': {
          if (!this.deps.restartMachine) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Machine restart is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.restartMachine({
            ...(request.params.restoreMachineId
              ? { restoreMachineId: request.params.restoreMachineId }
              : {}),
            requesterUserId: request.params.requesterUserId,
            requestToken: request.params.requestToken,
            requestId: request.params.requestId,
          });
          await this.settleMachineLifecycleResponse(request.replyTo, request.id, {
            action: 'restart',
            response,
          });
          return;
        }
        case 'machine/upgrade': {
          if (!this.deps.upgradeMachine) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Machine upgrade is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.upgradeMachine({
            requesterUserId: request.params.requesterUserId,
            requestToken: request.params.requestToken,
            requestId: request.params.requestId,
            targetVersion: request.params.targetVersion,
            upgrade: request.params.upgrade,
          });
          await this.settleMachineLifecycleResponse(request.replyTo, request.id, {
            action: 'upgrade',
            response,
          });
          return;
        }
        case 'machine/provider-rate-limits-refresh': {
          if (!this.deps.refreshMachineProviderRateLimits)
            throw new Error('Quota refresh unsupported');
          const response = await this.deps.refreshMachineProviderRateLimits(
            request.params.configId as AgentConfigId
          );
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'machine/acp-capabilities-refresh': {
          const controller = new AbortController();
          this.acpCapabilitiesRefreshControllers.set(request.id, controller);
          try {
            let progressWrites: Promise<void> = Promise.resolve();
            const appendProgress = (progress: MachineAcpBinaryProgressMessage) => {
              if (controller.signal.aborted) return;
              progressWrites = progressWrites
                .then(() =>
                  controller.signal.aborted
                    ? undefined
                    : appendResultResponse(request.replyTo, request.id, request.method, progress)
                )
                .catch(() => undefined);
            };
            const response = await this.deps.refreshMachineAcpCapabilities({
              configId: request.params.configId as AgentConfigId,
              force: request.params.force === true,
              ...(request.params.readModelOptions ? { readModelOptions: true as const } : {}),
              onAcpBinaryProgress: appendProgress,
              signal: controller.signal,
            });
            await progressWrites;
            if (!controller.signal.aborted) {
              await appendResultResponse(request.replyTo, request.id, request.method, response);
            }
            return;
          } catch (error) {
            if (controller.signal.aborted) return;
            throw error;
          } finally {
            if (this.acpCapabilitiesRefreshControllers.get(request.id) === controller) {
              this.acpCapabilitiesRefreshControllers.delete(request.id);
            }
          }
        }
        case 'machine/acp-capabilities-refresh-cancel': {
          this.acpCapabilitiesRefreshControllers.get(request.params.requestId)?.abort();
          return;
        }
        case 'machine/acp-authenticate': {
          if (!this.deps.authenticateMachineAcp) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'ACP authentication is not available on this machine.',
            });
            return;
          }
          const isStart = request.params.action === 'start';
          if (request.params.action === 'start') {
            requireRpcSecretRequestVersion(request.params.rpcSecretVersion);
          }
          const recipient =
            request.params.action === 'start' ? await createRpcSecretRecipient() : undefined;
          if (recipient) {
            this.acpAuthorizationCodeRecipients.get(request.params.requestId)?.dispose();
            this.acpAuthorizationCodeRecipients.set(request.params.requestId, recipient);
          }
          let progressWrites: Promise<void> = Promise.resolve();
          const appendProgress = (progress: MachineAcpAuthenticationProgressMessage) => {
            const acceptsInteractionInput =
              progress.status === 'auth-methods' ||
              progress.status === 'input-required' ||
              progress.requiresAuthorizationConsent === true;
            const safeProgress =
              recipient && (progress.acceptsAuthorizationCode || acceptsInteractionInput)
                ? {
                    ...progress,
                    ...(progress.acceptsAuthorizationCode
                      ? { authorizationCodePublicKey: recipient.publicKey }
                      : {}),
                    ...(acceptsInteractionInput
                      ? { authenticationInputPublicKey: recipient.publicKey }
                      : {}),
                  }
                : progress;
            progressWrites = progressWrites
              .then(() =>
                appendResultResponse(request.replyTo, request.id, request.method, safeProgress)
              )
              .catch(() => undefined);
          };

          let authorizationCode: string | undefined;
          let authenticationInput: string | undefined;
          if (request.params.action === 'submit-code') {
            const authenticationRequestId = request.params.authenticationRequestId;
            const authorizationCodeEnvelope = request.params.authorizationCodeEnvelope;
            const activeRecipient =
              this.acpAuthorizationCodeRecipients.get(authenticationRequestId);
            if (!activeRecipient) {
              throw new Error('Authorization-code recipient is no longer active.');
            }
            authorizationCode = await activeRecipient.decrypt(
              authorizationCodeEnvelope,
              getMachineAcpAuthorizationCodeSecretContext({
                workspaceId: this.deps.workspaceId,
                machineId: this.deps.machineId,
                authenticationRequestId,
              })
            );
            if (!authorizationCode.trim() || authorizationCode.length > 4096) {
              throw new Error('Invalid decrypted authorization-code input.');
            }
          }
          if (request.params.action === 'submit-input') {
            const authenticationRequestId = request.params.authenticationRequestId;
            const interactionId = request.params.interactionId;
            const authenticationInputEnvelope = request.params.authenticationInputEnvelope;
            const activeRecipient =
              this.acpAuthorizationCodeRecipients.get(authenticationRequestId);
            if (!activeRecipient) {
              throw new Error('Authentication-input recipient is no longer active.');
            }
            authenticationInput = await activeRecipient.decrypt(
              authenticationInputEnvelope,
              getMachineAcpAuthenticationInputSecretContext({
                workspaceId: this.deps.workspaceId,
                machineId: this.deps.machineId,
                authenticationRequestId,
                interactionId,
              })
            );
            if (!authenticationInput || authenticationInput.length > 65_536) {
              throw new Error('Invalid decrypted authentication input.');
            }
          }

          try {
            const response = await (() => {
              switch (request.params.action) {
                case 'start':
                  return this.deps.authenticateMachineAcp?.({
                    requestId: request.params.requestId,
                    action: request.params.action,
                    configId: request.params.configId as AgentConfigId,
                    methodId: request.params.methodId,
                    onProgress: appendProgress,
                  });
                case 'cancel':
                  return this.deps.authenticateMachineAcp?.({
                    requestId: request.params.requestId,
                    action: request.params.action,
                    authenticationRequestId: request.params.authenticationRequestId,
                    onProgress: appendProgress,
                  });
                case 'submit-code':
                  if (authorizationCode === undefined) {
                    throw new Error('Missing decrypted authorization-code input.');
                  }
                  return this.deps.authenticateMachineAcp?.({
                    requestId: request.params.requestId,
                    action: request.params.action,
                    authenticationRequestId: request.params.authenticationRequestId,
                    authorizationCode,
                    onProgress: appendProgress,
                  });
                case 'submit-input':
                  if (authenticationInput === undefined) {
                    throw new Error('Missing decrypted authentication input.');
                  }
                  return this.deps.authenticateMachineAcp?.({
                    requestId: request.params.requestId,
                    action: request.params.action,
                    authenticationRequestId: request.params.authenticationRequestId,
                    interactionId: request.params.interactionId,
                    authenticationInput,
                    onProgress: appendProgress,
                  });
                default:
                  throw new Error('Unsupported ACP authentication action.');
              }
            })();
            if (!response) {
              throw new Error('ACP authentication is not available on this machine.');
            }
            await progressWrites;
            await appendResultResponse(request.replyTo, request.id, request.method, response);
            return;
          } finally {
            const ended = isStart
              ? request.params.requestId
              : request.params.action === 'cancel'
                ? request.params.authenticationRequestId
                : undefined;
            if (ended !== undefined) {
              this.acpAuthorizationCodeRecipients.get(ended)?.dispose();
              this.acpAuthorizationCodeRecipients.delete(ended);
            }
          }
        }
        case 'machine/acp-binary-status': {
          if (!this.deps.getMachineAcpBinaryStatus) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'ACP binary status is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.getMachineAcpBinaryStatus(request.params);
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'machine/acp-binary-install': {
          if (!this.deps.installMachineAcpBinary) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'ACP binary install is not available on this machine.',
            });
            return;
          }
          let progressWrites: Promise<void> = Promise.resolve();
          const appendProgress = (progress: MachineAcpBinaryProgressMessage) => {
            progressWrites = progressWrites
              .then(() =>
                appendResultResponse(request.replyTo, request.id, request.method, progress)
              )
              .catch(() => undefined);
          };
          const response = await this.deps.installMachineAcpBinary({
            agentType: request.params.agentType,
            onAcpBinaryProgress: appendProgress,
          });
          await progressWrites;
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'machine/memory': {
          const response = this.deps.memoryProvider
            ? await this.deps.memoryProvider(request.params)
            : {
                type: 'machine/memory' as const,
                status: 'error' as const,
                memories: [],
                error: 'Memory providers are unavailable',
              };
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'machine/memory-repo': {
          const response: MachineMemoryRepoResponse =
            request.params.workspaceId !== this.deps.workspaceId
              ? {
                  type: 'machine/memory-repo',
                  ok: false,
                  errorCode: 'access_denied',
                  error: 'Memory repository workspace mismatch',
                }
              : this.deps.memoryRepo
                ? await this.deps.memoryRepo(request.params, { signal })
                : {
                    type: 'machine/memory-repo',
                    ok: false,
                    errorCode: 'unavailable',
                    error: 'Memory repository handler unavailable',
                  };
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'machine/pi-extensions': {
          if (!this.deps.listMachinePiExtensions) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Pi extension listing is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.listMachinePiExtensions({
            configId: request.params.configId as AgentConfigId | undefined,
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'machine/bug-report': {
          if (!this.deps.submitBugReport) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Bug report is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.submitBugReport({
            description: request.params.description,
            reporterUserId: request.params.reporterUserId,
            requestToken: request.params.requestToken,
            ...(request.params.clientLog ? { clientLog: request.params.clientLog } : {}),
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'session/withdraw-input': {
          if (!this.deps.withdrawSessionInput) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Queued input withdrawal is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.withdrawSessionInput({
            sessionId: request.params.sessionId as SessionId,
            userTurnId: request.params.userTurnId,
            requesterSessionId: request.params.requesterSessionId as SessionId,
            userId: request.params.userId,
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'session/cancel': {
          if (!this.deps.cancelSession) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Session cancel is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.cancelSession({
            sessionId: request.params.sessionId,
            turnId: request.params.turnId,
            subagentTaskId: request.params.subagentTaskId,
            ...(request.params.cancelId ? { cancelId: request.params.cancelId } : {}),
            ...(request.params.pauseInbox === undefined
              ? {}
              : { pauseInbox: request.params.pauseInbox }),
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'session/live-status': {
          if (!this.deps.getSessionLiveStatus) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Session live status is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.getSessionLiveStatus({
            sessionId: request.params.sessionId as SessionId,
            ...(request.params.includeActivity ? { includeActivity: true } : {}),
            ...(request.params.includeActiveTurnId ? { includeActiveTurnId: true } : {}),
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'session/steer': {
          if (!this.deps.steerSession) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Session steer is not available on this machine.',
            });
            return;
          }
          const inputConfig = normalizeSessionTurnInputConfig(request.params.inputConfig);
          if (!inputConfig) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.internalError,
              message: 'Steer input config could not be parsed.',
            });
            return;
          }
          const response = await this.deps.steerSession({
            sessionId: request.params.sessionId as SessionId,
            expectedTurnId: request.params.expectedTurnId,
            userTurnId: request.params.userTurnId,
            userId: request.params.userId,
            timestamp: request.params.timestamp,
            inputConfig,
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'session/goal': {
          if (!this.deps.controlSessionGoal) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Session goal control is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.controlSessionGoal({
            sessionId: request.params.sessionId as SessionId,
            action: request.params.action,
            ...(request.params.objective ? { objective: request.params.objective } : {}),
            userId: request.params.userId,
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'session/terminate': {
          if (!this.deps.terminateSession) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Session terminate is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.terminateSession({
            sessionId: request.params.sessionId as SessionId,
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'session/fork': {
          if (!this.deps.forkSession) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Session fork is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.forkSession({
            sourceSessionId: request.params.sourceSessionId,
            sourceTurnId: request.params.sourceTurnId,
            targetSessionId: request.params.targetSessionId,
            requestedByUserId: request.params.requestedByUserId,
            targetContext: request.params.targetContext,
            targetPlacement: request.params.targetPlacement,
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'session/generate-title': {
          if (!this.deps.generateSessionTitle) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Session title generation is not available on this machine.',
            });
            return;
          }
          const remainingMs = request.expiresAt - this.now();
          const requestSignal = Number.isFinite(remainingMs)
            ? AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, remainingMs))])
            : signal;
          const response = await this.deps.generateSessionTitle(
            {
              sessionId: request.params.sessionId,
              requestedByUserId: request.params.requestedByUserId,
            },
            { signal: requestSignal }
          );
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'session/edit-and-resend': {
          if (!this.deps.editAndResendSession) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Session edit and resend is not available on this machine.',
            });
            return;
          }
          const inputConfig = normalizeSessionTurnInputConfig(request.params.inputConfig);
          if (!inputConfig) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.internalError,
              message: 'Edit and resend input config could not be parsed.',
            });
            return;
          }
          const response = await this.deps.editAndResendSession({
            ...request.params,
            inputConfig,
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'session/queue-operation':
          // This legacy receiver never owns a versioned input. Even after a
          // host downgrade, a delayed request cannot enter dispatch-turn.
          await appendErrorResponse(request.replyTo, request.id, request.method, {
            code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
            message: 'Session queue operations are unavailable on this machine.',
          });
          return;
        case 'session/dispatch-turn': {
          if (!this.deps.dispatchSessionTurn) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Session turn dispatch is not available on this machine.',
            });
            return;
          }
          const inputConfig = normalizeSessionTurnInputConfig(request.params.inputConfig);
          if (!inputConfig) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.internalError,
              message: 'Dispatch turn input config could not be parsed.',
            });
            return;
          }
          const response = await this.deps.dispatchSessionTurn({
            sessionId: request.params.sessionId,
            userTurnId: request.params.userTurnId,
            userId: request.params.userId,
            timestamp: request.params.timestamp,
            inputOrigin: request.params.inputOrigin,
            inputConfig,
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'session/history-read': {
          const decoded = await this.decryptCodeCollabV2RequestParams(request.params);
          codeCollabOwnerSessionId = decoded.ownerSessionId;
          const params = SessionHistoryReadRpcPayloadSchema.parse(decoded.payload);
          await this.verifySessionHistoryOwnerSession(decoded.ownerSessionId, params.sessionId);
          if (signal.aborted || request.expiresAt <= this.now()) return;
          if (!this.deps.readSessionHistory) {
            await appendErrorResponse(
              request.replyTo,
              request.id,
              request.method,
              {
                code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
                message: 'Session history is not available on this machine.',
              },
              { codeCollabOwnerSessionId }
            );
            return;
          }
          const admit = async () => {
            // Native encrypted entry already verified the signer and the exact session.
            if (authenticatedNativeRead) {
              if (
                !historyAuthority ||
                historyAuthority.signal.aborted ||
                !historyAuthority.isCurrent()
              )
                throw new LoroStreamsRpcHandlerError(
                  'session_history_read_denied',
                  'Session history read access was withdrawn.'
                );
              return;
            }
            if (
              !(await this.deps.authorizeSessionHistoryRead?.({
                sessionId: params.sessionId,
                readProof: params.readProof,
              }))
            )
              throw new LoroStreamsRpcHandlerError(
                'session_history_read_denied',
                'Session history read access was refused.'
              );
          };
          await admit();
          historyOperationStarted = true;
          if (this.stopped || signal.aborted || request.expiresAt <= this.now()) return;
          const response = await this.deps.readSessionHistory({
            sessionId: params.sessionId,
            query: params.query,
            signal,
          });
          await admit();
          await appendResultResponse(request.replyTo, request.id, request.method, response, {
            codeCollabOwnerSessionId,
            beforeSend: async () => {
              if (signal.aborted || request.expiresAt <= this.now())
                throw new Error('history_read_expired');
              await admit();
            },
          });
          return;
        }
        case 'session/history-subscribe':
        case 'session/history-unsubscribe': {
          const decoded = await this.decryptCodeCollabV2RequestParams(request.params);
          codeCollabOwnerSessionId = decoded.ownerSessionId;
          const { sessionId, readProof, subscription } =
            SessionHistorySubscriptionRpcPayloadSchema.parse(decoded.payload);
          if ((request.method === 'session/history-subscribe') !== (subscription.action === 'open'))
            throw new LoroStreamsRpcHandlerError(
              'invalid_request',
              'History subscription method mismatch'
            );
          await this.verifySessionHistoryOwnerSession(decoded.ownerSessionId, sessionId);
          if (signal.aborted || request.expiresAt <= this.now()) return;
          const assertCurrent = () => {
            if (signal.aborted || request.expiresAt <= this.now())
              throw new LoroStreamsRpcHandlerError(
                'request_expired',
                'History subscription expired.'
              );
          };
          const admit = async () => {
            assertCurrent();
            if (!(await this.deps.authorizeSessionHistoryRead?.({ sessionId, readProof })))
              throw new LoroStreamsRpcHandlerError(
                'session_history_read_denied',
                'Session history read access was refused.'
              );
            assertCurrent();
          };
          await admit();
          const subscribe = this.deps.subscribeSessionHistory;
          if (!subscribe)
            throw new LoroStreamsRpcHandlerError(
              LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              'History subscription unavailable'
            );
          const leaseSignal = AbortSignal.any([
            signal,
            AbortSignal.timeout(
              Math.min(
                SESSION_HISTORY_SUBSCRIPTION_LEASE_MS,
                Math.max(0, request.expiresAt - this.now() - 1000)
              )
            ),
          ]);
          const response = {
            type: 'session/history-subscription_response' as const,
            sessionId,
            subscriptionId: subscription.id,
          };
          historyOperationStarted = true;
          const senderDigest = await crypto.subtle.digest(
            'SHA-256',
            new TextEncoder().encode(readProof)
          );
          await subscribe({
            sessionId,
            subscriber: JSON.stringify([request.replyTo, Array.from(new Uint8Array(senderDigest))]),
            subscription,
            signal: leaseSignal,
            admit,
            publish: async (publication, publicationSignal) => {
              if (publicationSignal.aborted || leaseSignal.aborted) return;
              await appendResultResponse(
                request.replyTo,
                request.id,
                request.method,
                { ...response, event: 'publication', publication },
                {
                  codeCollabOwnerSessionId,
                  beforeSend: async () => {
                    publicationSignal.throwIfAborted();
                    leaseSignal.throwIfAborted();
                    await admit();
                    publicationSignal.throwIfAborted();
                    leaseSignal.throwIfAborted();
                  },
                }
              );
            },
          });
          if (!signal.aborted && request.expiresAt > this.now())
            await appendResultResponse(
              request.replyTo,
              request.id,
              request.method,
              { ...response, event: 'closed' },
              { codeCollabOwnerSessionId }
            );
          return;
        }
        case 'session/history-write': {
          const decoded = await this.decryptCodeCollabV2RequestParams(request.params);
          codeCollabOwnerSessionId = decoded.ownerSessionId;
          const params = SessionHistoryWriteRpcPayloadSchema.parse(decoded.payload);
          await this.verifySessionHistoryOwnerSession(decoded.ownerSessionId, params.sessionId);
          if (signal.aborted || request.expiresAt <= this.now()) return;
          if (!this.deps.writeSessionHistory) {
            await appendErrorResponse(
              request.replyTo,
              request.id,
              request.method,
              {
                code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
                message: 'Session history is not available on this machine.',
              },
              { codeCollabOwnerSessionId }
            );
            return;
          }
          const proof = await this.deps.authorizeSessionHistoryWrite?.({
            sessionId: params.sessionId,
            writeProof: params.writeProof,
            requestId: request.id,
            operation: params.operation,
            payload: params.payload,
          });
          if (!proof || !Number.isSafeInteger(proof.expiresAt) || proof.expiresAt <= this.now())
            throw new LoroStreamsRpcHandlerError(
              'session_history_write_denied',
              'Session history editing was refused.'
            );
          if (this.stopped || signal.aborted || request.expiresAt <= this.now()) return;
          // Retain the claim until its bearer proof expires, including across restart.
          // An uncertain write outcome never permits executing that proof twice.
          await this.deps.historyRequestRejections!.put(
            request,
            {
              code: 'session_history_write_already_claimed',
              message:
                'This history write was already admitted; its outcome may be unknown. Do not replay it.',
            },
            Math.max(request.expiresAt, proof.expiresAt)
          );
          if (
            this.stopped ||
            signal.aborted ||
            request.expiresAt <= this.now() ||
            proof.expiresAt <= this.now()
          )
            return;
          historyOperationStarted = true;
          const response = await this.deps.writeSessionHistory({
            sessionId: params.sessionId as SessionId,
            operation: params.operation,
            payload: params.payload,
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response, {
            codeCollabOwnerSessionId,
          });
          return;
        }
        case 'code-collab/open-text': {
          const decoded = await this.decryptCodeCollabV2RequestParams(request.params);
          codeCollabOwnerSessionId = decoded.ownerSessionId;
          const params = CodeCollabV2OpenTextRequestSchema.parse(decoded.payload);
          await this.verifyCodeCollabV2OwnerSession(decoded.ownerSessionId, params.sessionId);
          if (!this.deps.openCodeCollabText) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Code Collab open-text is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.openCodeCollabText({
            sessionId: params.sessionId as SessionId,
            path: params.path,
            ...(params.rootId === undefined ? {} : { rootId: params.rootId }),
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response, {
            codeCollabOwnerSessionId: decoded.ownerSessionId,
          });
          return;
        }
        case 'code-collab/refresh-text': {
          const decoded = await this.decryptCodeCollabV2RequestParams(request.params);
          codeCollabOwnerSessionId = decoded.ownerSessionId;
          const params = CodeCollabV2RefreshTextRequestSchema.parse(decoded.payload);
          await this.verifyCodeCollabV2OwnerSession(decoded.ownerSessionId, params.sessionId);
          if (!this.deps.refreshCodeCollabText) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Code Collab refresh-text is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.refreshCodeCollabText({
            sessionId: params.sessionId as SessionId,
            path: params.path,
            digest: params.digest,
            ...(params.rootId === undefined ? {} : { rootId: params.rootId }),
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response, {
            codeCollabOwnerSessionId: decoded.ownerSessionId,
          });
          return;
        }
        case 'code-collab/save-text': {
          const decoded = await this.decryptCodeCollabV2RequestParams(request.params);
          codeCollabOwnerSessionId = decoded.ownerSessionId;
          const params = CodeCollabV2SaveTextRequestSchema.parse(decoded.payload);
          await this.verifyCodeCollabV2OwnerSession(decoded.ownerSessionId, params.sessionId);
          if (!this.deps.saveCodeCollabText) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Code Collab save-text is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.saveCodeCollabText({
            sessionId: params.sessionId as SessionId,
            requestedByUserId: params.requestedByUserId,
            path: params.path,
            baseDigest: params.baseDigest,
            text: params.text,
            ...(params.rootId === undefined ? {} : { rootId: params.rootId }),
            ...(params.format === undefined ? {} : { format: params.format }),
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response, {
            codeCollabOwnerSessionId: decoded.ownerSessionId,
          });
          return;
        }
        case 'code-collab/open-diff-manifest': {
          const decoded = await this.decryptCodeCollabV2RequestParams(request.params);
          codeCollabOwnerSessionId = decoded.ownerSessionId;
          const params = CodeCollabOpenDiffManifestRequestSchema.parse(decoded.payload);
          await this.verifyCodeCollabV2OwnerSession(decoded.ownerSessionId, params.sessionId);
          const handler = this.deps.openCodeCollabDiffManifest;
          if (!handler) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Diff blob transport is unavailable.',
            });
            return;
          }
          const measureBytes = createEncryptedCodeCollabV2RpcResponseMeasurer({
            id: request.id,
            method: request.method,
            rpcVersion: this.deps.rpcVersion ?? LORO_STREAMS_RPC_VERSION,
            machineId: this.deps.machineId,
            ownerSessionId: decoded.ownerSessionId,
          });
          const response = await handler(params, {
            plane: 'remote',
            measureResponse: async (value) => measureBytes(value),
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response, {
            codeCollabOwnerSessionId: decoded.ownerSessionId,
          });
          return;
        }
        case 'code-collab/read-blob': {
          const decoded = await this.decryptCodeCollabV2RequestParams(request.params);
          codeCollabOwnerSessionId = decoded.ownerSessionId;
          const params = CodeCollabReadBlobRequestSchema.parse(decoded.payload);
          await this.verifyCodeCollabV2OwnerSession(decoded.ownerSessionId, params.sessionId);
          const handler = this.deps.readCodeCollabBlob;
          if (!handler) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Diff blob transport is unavailable.',
            });
            return;
          }
          const measureBytes = createEncryptedCodeCollabV2RpcResponseMeasurer({
            id: request.id,
            method: request.method,
            rpcVersion: this.deps.rpcVersion ?? LORO_STREAMS_RPC_VERSION,
            machineId: this.deps.machineId,
            ownerSessionId: decoded.ownerSessionId,
          });
          const response = await handler(params, {
            plane: 'remote',
            measureResponse: async (value) => measureBytes(value),
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response, {
            codeCollabOwnerSessionId: decoded.ownerSessionId,
          });
          return;
        }
        case 'code-collab/open-current-diff': {
          const decoded = await this.decryptCodeCollabV2RequestParams(request.params);
          codeCollabOwnerSessionId = decoded.ownerSessionId;
          const params = CodeCollabV2OpenCurrentDiffRequestSchema.parse(decoded.payload);
          await this.verifyCodeCollabV2OwnerSession(decoded.ownerSessionId, params.sessionId);
          if (!this.deps.openCodeCollabCurrentDiff) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Code Collab open-current-diff is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.openCodeCollabCurrentDiff({
            sessionId: params.sessionId as SessionId,
            path: params.path,
            ...(params.rootId === undefined ? {} : { rootId: params.rootId }),
            ...(params.scope === undefined ? {} : { scope: params.scope }),
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response, {
            codeCollabOwnerSessionId: decoded.ownerSessionId,
          });
          return;
        }
        case 'code-collab/open-all-changes-diff': {
          const decoded = await this.decryptCodeCollabV2RequestParams(request.params);
          codeCollabOwnerSessionId = decoded.ownerSessionId;
          const params = CodeCollabV2OpenAllChangesDiffRequestSchema.parse(decoded.payload);
          await this.verifyCodeCollabV2OwnerSession(decoded.ownerSessionId, params.sessionId);
          if (!this.deps.openCodeCollabAllChangesDiff) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Code Collab open-all-changes-diff is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.openCodeCollabAllChangesDiff({
            sessionId: params.sessionId as SessionId,
            ...(params.rootId === undefined ? {} : { rootId: params.rootId }),
            ...(params.focusPath === undefined ? {} : { focusPath: params.focusPath }),
            ...(params.scope === undefined ? {} : { scope: params.scope }),
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response, {
            codeCollabOwnerSessionId: decoded.ownerSessionId,
          });
          return;
        }
        case 'code-collab/open-turn-diff': {
          const decoded = await this.decryptCodeCollabV2RequestParams(request.params);
          codeCollabOwnerSessionId = decoded.ownerSessionId;
          const params = CodeCollabV2OpenTurnDiffRequestSchema.parse(decoded.payload);
          await this.verifyCodeCollabV2OwnerSession(decoded.ownerSessionId, params.sessionId);
          if (!this.deps.openCodeCollabTurnDiff) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Code Collab open-turn-diff is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.openCodeCollabTurnDiff({
            sessionId: params.sessionId as SessionId,
            turnId: params.turnId,
            path: params.path,
            ...(params.rootId === undefined ? {} : { rootId: params.rootId }),
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response, {
            codeCollabOwnerSessionId: decoded.ownerSessionId,
          });
          return;
        }
        case 'code-collab/init-directory': {
          const decoded = await this.decryptCodeCollabV2RequestParams(request.params);
          codeCollabOwnerSessionId = decoded.ownerSessionId;
          const params = CodeCollabV2InitDirectoryRequestSchema.parse(decoded.payload);
          await this.verifyCodeCollabV2OwnerSession(decoded.ownerSessionId, params.sessionId);
          if (!this.deps.initCodeCollabDirectory) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Code Collab init-directory is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.initCodeCollabDirectory({
            sessionId: params.sessionId as SessionId,
            path: params.path,
            ...(params.rootId === undefined ? {} : { rootId: params.rootId }),
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response, {
            codeCollabOwnerSessionId: decoded.ownerSessionId,
          });
          return;
        }
        case 'code-collab/search-files':
        case 'code-collab/list-dir':
        case 'code-collab/check-paths': {
          const decoded = await this.decryptCodeCollabV2RequestParams(request.params);
          codeCollabOwnerSessionId = decoded.ownerSessionId;
          let response:
            | CodeCollabV2SearchFilesOk
            | CodeCollabV2ListDirOk
            | CodeCollabV2CheckPathsOk;
          if (request.method === 'code-collab/search-files') {
            const params = CodeCollabV2SearchFilesRequestSchema.parse(decoded.payload);
            await this.verifyCodeCollabV2OwnerSession(decoded.ownerSessionId, params.sessionId);
            if (!this.deps.searchCodeCollabFiles) {
              await appendErrorResponse(request.replyTo, request.id, request.method, {
                code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
                message: 'Code Collab search-files is not available on this machine.',
              });
              return;
            }
            response = await this.deps.searchCodeCollabFiles(params);
          } else if (request.method === 'code-collab/list-dir') {
            const params = CodeCollabV2ListDirRequestSchema.parse(decoded.payload);
            await this.verifyCodeCollabV2OwnerSession(decoded.ownerSessionId, params.sessionId);
            if (!this.deps.listCodeCollabDirectory) {
              await appendErrorResponse(request.replyTo, request.id, request.method, {
                code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
                message: 'Code Collab list-dir is not available on this machine.',
              });
              return;
            }
            response = await this.deps.listCodeCollabDirectory(params);
          } else {
            const params = CodeCollabV2CheckPathsRequestSchema.parse(decoded.payload);
            await this.verifyCodeCollabV2OwnerSession(decoded.ownerSessionId, params.sessionId);
            if (!this.deps.checkCodeCollabPaths) {
              await appendErrorResponse(request.replyTo, request.id, request.method, {
                code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
                message: 'Code Collab check-paths is not available on this machine.',
              });
              return;
            }
            response = await this.deps.checkCodeCollabPaths(params);
          }
          await appendResultResponse(request.replyTo, request.id, request.method, response, {
            codeCollabOwnerSessionId: decoded.ownerSessionId,
          });
          return;
        }
        case 'code-collab/lsp-definition': {
          const decoded = await this.decryptCodeCollabV2RequestParams(request.params);
          codeCollabOwnerSessionId = decoded.ownerSessionId;
          const params = CodeCollabV2LspRpcParamsSchema.parse(decoded.payload);
          await this.verifyCodeCollabV2OwnerSession(decoded.ownerSessionId, params.sessionId);
          if (!this.deps.getCodeCollabLspDefinition) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Code Collab LSP definition is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.getCodeCollabLspDefinition({
            sessionId: params.sessionId as SessionId,
            path: params.path,
            ...(params.rootId === undefined ? {} : { rootId: params.rootId }),
            ...(params.line === undefined ? {} : { line: params.line }),
            ...(params.character === undefined ? {} : { character: params.character }),
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response, {
            codeCollabOwnerSessionId: decoded.ownerSessionId,
          });
          return;
        }
        case 'code-collab/lsp-references': {
          const decoded = await this.decryptCodeCollabV2RequestParams(request.params);
          codeCollabOwnerSessionId = decoded.ownerSessionId;
          const params = CodeCollabV2LspRpcParamsSchema.parse(decoded.payload);
          await this.verifyCodeCollabV2OwnerSession(decoded.ownerSessionId, params.sessionId);
          if (!this.deps.getCodeCollabLspReferences) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Code Collab LSP references is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.getCodeCollabLspReferences({
            sessionId: params.sessionId as SessionId,
            path: params.path,
            ...(params.rootId === undefined ? {} : { rootId: params.rootId }),
            ...(params.line === undefined ? {} : { line: params.line }),
            ...(params.character === undefined ? {} : { character: params.character }),
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response, {
            codeCollabOwnerSessionId: decoded.ownerSessionId,
          });
          return;
        }
        case 'file/download-chunk': {
          const decoded = await this.decryptCodeCollabV2RequestParams(request.params);
          codeCollabOwnerSessionId = decoded.ownerSessionId;
          const params = FileDownloadRequestSchema.parse(decoded.payload);
          await this.verifyCodeCollabV2OwnerSession(decoded.ownerSessionId, params.sessionId);
          const response: FileDownloadResponse = this.deps.downloadFileChunk
            ? await this.deps.downloadFileChunk(params)
            : { status: 'error', code: 'unsupported_protocol' };
          await appendResultResponse(request.replyTo, request.id, request.method, response, {
            codeCollabOwnerSessionId: decoded.ownerSessionId,
          });
          return;
        }
        case 'file/list-dir': {
          const decoded = await this.decryptCodeCollabV2RequestParams(request.params);
          codeCollabOwnerSessionId = decoded.ownerSessionId;
          const params = SessionDirectoryListRequestSchema.parse(decoded.payload);
          // Same owner binding as file/preview: a client cannot list another
          // session's workspace by swapping the session id.
          await this.verifyCodeCollabV2OwnerSession(decoded.ownerSessionId, params.sessionId);
          const response: SessionDirectoryListResponse = this.deps.listSessionDirectory
            ? await this.deps.listSessionDirectory(params)
            : filePreviewV3Error('unsupported_protocol', {
                message: 'Session folder listing is not available on this machine.',
              });
          await appendResultResponse(request.replyTo, request.id, request.method, response, {
            codeCollabOwnerSessionId: decoded.ownerSessionId,
          });
          return;
        }
        case 'file/preview': {
          const decoded = await this.decryptCodeCollabV2RequestParams(request.params);
          codeCollabOwnerSessionId = decoded.ownerSessionId;
          const params = FilePreviewV3RequestSchema.parse(decoded.payload);
          // Same owner binding as Code Collab reads: the envelope's owner must be
          // the session's real owner, so a client cannot read another session's
          // workspace by swapping the session id.
          await this.verifyCodeCollabV2OwnerSession(decoded.ownerSessionId, params.sessionId);
          const response: FilePreviewV3Response = this.deps.previewFile
            ? await this.deps.previewFile(params)
            : filePreviewV3Error('transient_io', {
                message: 'File preview is not available on this machine.',
                path: params.path,
              });
          await appendResultResponse(request.replyTo, request.id, request.method, response, {
            codeCollabOwnerSessionId: decoded.ownerSessionId,
          });
          return;
        }
        case 'session/preview-create': {
          if (!this.deps.createSessionPreview) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Session preview creation is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.createSessionPreview({
            sessionId: request.params.sessionId as SessionId,
            requestedByUserId: request.params.requestedByUserId,
            proof: request.params.proof,
            target: request.params.target,
            approval: request.params.approval,
            restart: request.params.restart,
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'ios-simulator/control': {
          if (!this.deps.controlIosSimulator)
            throw new Error('iOS Simulator is not supported by this machine.');
          const response = await this.deps.controlIosSimulator(request.params);
          const { viewerUrl, ...preview } = response.preview ?? {};
          const viewerUrlEnvelope = viewerUrl
            ? await encryptRpcSecret(
                request.params.responseKey,
                viewerUrl,
                getIosSimulatorViewerSecretContext({
                  workspaceId: this.deps.workspaceId,
                  machineId: this.deps.machineId,
                  sessionId: request.params.sessionId,
                  requestId: request.params.proof.requestId,
                })
              )
            : undefined;
          const wire = IosSimulatorRemoteResponseSchema.parse({
            ...response,
            preview: response.preview ? { ...preview, viewerUrlEnvelope } : undefined,
          });
          await appendResultResponse(request.replyTo, request.id, request.method, wire);
          return;
        }
        case 'android-emulator/control': {
          if (!this.deps.controlAndroidEmulator)
            throw new Error('Android Emulator is not supported by this machine.');
          const response = await this.deps.controlAndroidEmulator(request.params);
          const { viewerUrl, ...preview } = response.preview ?? {};
          const viewerUrlEnvelope = viewerUrl
            ? await encryptRpcSecret(
                request.params.responseKey,
                viewerUrl,
                getAndroidEmulatorViewerSecretContext({
                  workspaceId: this.deps.workspaceId,
                  machineId: this.deps.machineId,
                  sessionId: request.params.sessionId,
                  requestId: request.params.proof.requestId,
                })
              )
            : undefined;
          const wire = AndroidEmulatorRemoteResponseSchema.parse({
            ...response,
            preview: response.preview ? { ...preview, viewerUrlEnvelope } : undefined,
          });
          await appendResultResponse(request.replyTo, request.id, request.method, wire);
          return;
        }
        case 'session/preview-status': {
          if (!this.deps.getSessionPreviewStatus) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Preview status is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.getSessionPreviewStatus({
            ...request.params,
            sessionId: request.params.sessionId as SessionId,
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'session/preview-revoke': {
          if (!this.deps.revokeSessionPreview) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Session preview revocation is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.revokeSessionPreview({
            sessionId: request.params.sessionId as SessionId,
            requestedByUserId: request.params.requestedByUserId,
            proof: request.params.proof,
            reason: request.params.reason,
            ...(request.params.stopProcess ? { stopProcess: true } : {}),
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'project/probe-local-member': {
          if (!this.deps.probeLocalProjectMember) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Project group member probing is not available on this machine.',
            });
            return;
          }
          const result = await this.deps.probeLocalProjectMember({
            localProjectId: request.params.localProjectId as LocalProjectId,
            requestedByUserId: request.params.requestedByUserId,
          });
          await appendResultResponse(request.replyTo, request.id, request.method, result);
          return;
        }
        case 'local-project/git-state': {
          if (!this.deps.getLocalProjectGitState) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Local project Git state is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.getLocalProjectGitState({
            localProjectId: request.params.localProjectId as LocalProjectId,
            requestedByUserId: request.params.requestedByUserId,
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'local-project/list-branches': {
          if (!this.deps.listLocalProjectBranches) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Local project branch listing is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.listLocalProjectBranches({
            localProjectId: request.params.localProjectId as LocalProjectId,
            requestedByUserId: request.params.requestedByUserId,
            query: request.params.query,
            limit: request.params.limit,
            cursor: request.params.cursor,
          });
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
        case 'local-project/control': {
          if (!this.deps.dispatchLocalProjectControl) {
            await appendErrorResponse(request.replyTo, request.id, request.method, {
              code: LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable,
              message: 'Local project control is not available on this machine.',
            });
            return;
          }
          const response = await this.deps.dispatchLocalProjectControl(
            request.params.request as LocalProjectControlRequest
          );
          await appendResultResponse(request.replyTo, request.id, request.method, response);
          return;
        }
      }
    } catch (error) {
      if (
        signal.aborted &&
        (request.method === 'session/history-read' ||
          request.method === 'session/history-subscribe' ||
          request.method === 'session/history-unsubscribe' ||
          request.method === 'session/history-write')
      )
        return;
      let failure = error;
      if (
        isHistoryRequest(request) &&
        !historyOperationStarted &&
        !replayedRejection &&
        error instanceof LoroStreamsRpcHandlerError &&
        SESSION_HISTORY_PRECONDITION_CODES.some((code) => code === error.code) &&
        this.deps.historyRequestRejections
      ) {
        try {
          const rejection = await this.deps.historyRequestRejections.put(request, {
            code: error.code as SessionHistoryRpcRejection['code'],
            message: error.message,
          });
          failure = new LoroStreamsRpcHandlerError(
            rejection.code,
            rejection.message,
            error.context
          );
        } catch (cause) {
          this.deps.logger.warn(
            `[rpc-server:${this.deps.machineId}] could not persist history refusal (request=${request.id})`
          );
          const unavailable = new LoroStreamsRpcHandlerError(
            'session_history_request_state_unavailable',
            'Session history request state could not be saved.'
          );
          unavailable.cause = cause;
          failure = unavailable;
        }
      }
      const message = failure instanceof Error ? failure.message : String(failure);
      if (isHistoryRequest(request) && signal.aborted) return;
      if (failure instanceof LoroStreamsRpcHandlerError) {
        this.deps.logger.warn(
          `[rpc-server:${this.deps.machineId}] request rejected ${JSON.stringify({
            rpcRequestId: request.id,
            method: request.method,
            code: failure.code,
            ...failure.context,
          })}`
        );
      }
      const codeCollabError = request.method.startsWith('code-collab/')
        ? toCodeCollabRpcError(failure)
        : request.method === 'file/preview' ||
            request.method === 'file/download-chunk' ||
            request.method === 'file/list-dir'
          ? toFilePreviewRpcError(failure, message)
          : null;
      await appendErrorResponse(
        request.replyTo,
        request.id,
        request.method,
        {
          code:
            codeCollabError?.code ??
            (failure instanceof LoroStreamsRpcHandlerError
              ? failure.code
              : LORO_STREAMS_RPC_ERROR_CODES.internalError),
          message: codeCollabError?.message ?? message,
          ...(codeCollabError?.data === undefined ? {} : { data: codeCollabError.data }),
        },
        {
          codeCollabOwnerSessionId,
        }
      );
    }
  }

  private async settleMachineLifecycleResponse(
    replyTo: string,
    requestId: string,
    event:
      | { action: 'restart'; response: MachineRestartResponse }
      | { action: 'upgrade'; response: MachineUpgradeResponse }
  ): Promise<void> {
    const method = event.action === 'restart' ? 'machine/restart' : 'machine/upgrade';
    if (!event.response.accepted) {
      await this.appendResultResponse(replyTo, requestId, method, event.response);
      return;
    }

    // Preparation already accepted the operation (including persisting upgrade
    // intent). Delivery failure must not leave it pending forever. The race also
    // observes a late append rejection without triggering the action a second time.
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.appendResultResponse(replyTo, requestId, method, event.response),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error('Machine lifecycle ACK deadline exceeded')),
            MACHINE_LIFECYCLE_ACK_TIMEOUT_MS
          );
        }),
      ]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.logger.warn(
        `[rpc-server:${this.deps.machineId}] ${event.action} ACK failed for ${requestId}; continuing accepted operation: ${message}`
      );
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
    this.deps.onMachineLifecycleResponseSettled?.(event);
  }

  private async decryptCodeCollabV2RequestParams(
    value: unknown
  ): Promise<{ ownerSessionId: string; payload: unknown }> {
    const envelope = CodeCollabV2RpcContentEnvelopeSchema.parse(value);
    return {
      ownerSessionId: envelope.ownerSessionId,
      payload: await decryptCodeCollabV2RpcPayload(envelope),
    };
  }

  private async verifyCodeCollabV2OwnerSession(
    envelopeOwnerSessionId: string,
    businessSessionId: string
  ): Promise<void> {
    const resolveOwnerSessionId = this.deps.resolveCodeCollabOwnerSessionId;
    if (!resolveOwnerSessionId) {
      return;
    }
    const expectedOwnerSessionId = await resolveOwnerSessionId(businessSessionId as SessionId);
    if (expectedOwnerSessionId !== envelopeOwnerSessionId) {
      throw codeCollabOwnerMismatchError();
    }
  }

  private async verifySessionHistoryOwnerSession(
    envelopeOwnerSessionId: string,
    businessSessionId: string
  ): Promise<void> {
    const resolveOwnerSessionId = this.deps.resolveSessionHistoryOwnerSessionId;
    const expectedOwnerSessionId = resolveOwnerSessionId
      ? await resolveOwnerSessionId(businessSessionId as SessionId, {
          signal: this.stopController.signal,
        })
      : businessSessionId;
    if (expectedOwnerSessionId !== envelopeOwnerSessionId) {
      throw new Error('Session history RPC owner session mismatch.');
    }
  }

  private async appendResultResponse(
    replyTo: string,
    requestId: string,
    method: LoroStreamsRpcMethod,
    result:
      | RemoteAutomationHandshake
      | RemoteAutomationRpcResult
      | RemoteAutomationEncryptedResponse
      | MachineStatusResponse
      | MachinePreviewControlResponse
      | MachinePingResponse
      | MachineProviderRateLimitsRefreshResponse
      | MachineAcpCapabilitiesRefreshResponse
      | MachineAcpAuthenticateResponse
      | MachineAcpAuthenticationProgressMessage
      | SorbetRemoteControlResponse
      | MachineGitHostRemoteControlResponse
      | MachineBotTriggersRemoteControlResponse
      | MachineBotRequestsRemoteControlResponse
      | AgentConfigRpcResult
      | MachineRestartResponse
      | MachineUpgradeResponse
      | MachineAcpBinaryStatusResponse
      | MachineAcpBinaryInstallResponse
      | MachineAcpBinaryProgressMessage
      | MachineBugReportResponse
      | MemoryProviderResponse
      | MachineMemoryRepoResponse
      | MachinePiExtensionsResponse
      | SessionCancelResponse
      | LoroSessionLiveStatusRpcResponse
      | SessionWithdrawInputResponse
      | SessionSteerResponse
      | SessionGoalResponse
      | SessionTerminateResponse
      | SessionForkResponse
      | SessionGenerateTitleResponse
      | SessionEditAndResendResponse
      | SessionDispatchTurnResponse
      | SessionHistoryReadResponse
      | SessionHistorySubscriptionResponse
      | SessionHistoryWriteResponse
      | CodeCollabV2Error
      | CodeCollabV2OpenTextOk
      | CodeCollabV2RefreshTextResponse
      | CodeCollabV2SaveTextResponse
      | CodeCollabOpenDiffManifestResponse
      | CodeCollabReadBlobResponse
      | CodeCollabV2OpenCurrentDiffResponse
      | CodeCollabV2OpenAllChangesDiffResponse
      | CodeCollabV2OpenTurnDiffResponse
      | CodeCollabV2InitDirectoryOk
      | CodeCollabV2SearchFilesOk
      | CodeCollabV2ListDirOk
      | CodeCollabV2CheckPathsOk
      | CodeCollabV2LspUnsupported
      | FilePreviewV3Response
      | FileDownloadResponse
      | SessionDirectoryListResponse
      | SessionPreviewCreateResponse
      | SessionPreviewRevokeResponse
      | SessionPreviewStatusResponse
      | IosSimulatorResponse
      | AndroidEmulatorResponse
      | ProjectProbeLocalMemberResult
      | LocalProjectGitStateRpcResponse
      | LocalProjectListBranchesRpcResponse
      | LocalProjectControlResponse,
    options: {
      readonly codeCollabOwnerSessionId?: string;
      readonly beforeSend?: () => Promise<void>;
    } = {},
    response?: (payload: unknown) => Promise<void>
  ): Promise<void> {
    const wireResult =
      options.codeCollabOwnerSessionId === undefined
        ? result
        : await encryptCodeCollabV2RpcPayload(options.codeCollabOwnerSessionId, result);
    await options.beforeSend?.();
    await (
      response ?? ((payload: unknown) => this.appendResponse(replyTo, payload, options.beforeSend))
    )({
      jsonrpc: JSON_RPC_VERSION,
      id: requestId,
      method,
      rpcVersion: this.deps.rpcVersion ?? LORO_STREAMS_RPC_VERSION,
      machineId: this.deps.machineId,
      result: wireResult,
    });
  }
  private async appendErrorResponse(
    replyTo: string,
    requestId: string,
    method: LoroStreamsRpcMethod,
    error: {
      code: string;
      message: string;
      data?: unknown;
    },
    options: { readonly codeCollabOwnerSessionId?: string } = {},
    response?: (payload: unknown) => Promise<void>
  ): Promise<void> {
    const wireError =
      options.codeCollabOwnerSessionId === undefined || error.data === undefined
        ? error
        : {
            ...error,
            data: await encryptCodeCollabV2RpcPayload(options.codeCollabOwnerSessionId, error.data),
          };
    await (response ?? ((payload: unknown) => this.appendResponse(replyTo, payload)))({
      jsonrpc: JSON_RPC_VERSION,
      id: requestId,
      method,
      rpcVersion: this.deps.rpcVersion ?? LORO_STREAMS_RPC_VERSION,
      machineId: this.deps.machineId,
      error: wireError,
    });
  }

  private async appendResponse(
    replyTo: string,
    payload: unknown,
    beforeSend?: () => Promise<void>
  ): Promise<void> {
    // The host POSTs the RPC response to the per-client response stream over
    // HTTP. That request can fail transiently — a raw network error
    // ("fetch failed", e.g. a connection reset or a stalled event loop) or a
    // gateway 5xx — which previously surfaced to the web client as
    // `internal_error: Failed to append to stream …: fetch failed` and showed
    // up as a directory that "sometimes" fails to open. Retry those with a
    // short backoff; a 404 still means the stream needs creating first, and
    // non-404 4xx (e.g. payload rejected) is not retryable.
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await beforeSend?.();
        await this.streamClient.appendJson(replyTo, payload);
        return;
      } catch (error) {
        if (error instanceof LoroStreamsGatewayError && error.status === 404) {
          await this.streamClient.ensureJsonStream(
            replyTo,
            this.deps.retentionSeconds ?? LORO_STREAMS_RPC_RETENTION_SECONDS
          );
          await beforeSend?.();
          await this.streamClient.appendJson(replyTo, payload);
          return;
        }
        const retryable = !(error instanceof LoroStreamsGatewayError) || error.status >= 500;
        if (!retryable || attempt >= maxAttempts) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, attempt * 200));
      }
    }
  }
}
