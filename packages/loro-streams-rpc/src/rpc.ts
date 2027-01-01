import {
  classifyJsonStreamReadFailure,
  compareJsonStreamOffsets,
  isInitialJsonStreamOffset,
  isPositiveJsonStreamOffset,
  isStreamTailBehindOffset,
  LORO_JSON_STREAM_START_OFFSET,
  resetJsonStreamReadState,
  type LoroJsonStreamState,
} from './stream-recovery';
import { createStreamsAttribution, type StreamsHost } from '@lody/shared/streams-attribution';
import {
  CODE_COLLAB_V3_MAX_MESSAGE_BYTES,
  CodeCollabV3CommonRoutingFieldsSchema,
  CodeCollabV3DiffReadRequestSchema,
  CodeCollabV3DiffRequestSchema,
  CodeCollabV3ErrorCodeSchema,
  CodeCollabV3ErrorResponseSchema,
  CodeCollabV3QueryRequestSchema,
  CodeCollabV3ReadRequestSchema,
  CodeCollabV3SaveRequestSchema,
  safeParseCodeCollabV3SaveResponseForRequest,
  type CodeCollabV3SaveRequest,
  type CodeCollabV3SaveResponse,
  CodeCollabV3StreamsRequestProofSchema,
  isCodeCollabV3RemoteMethod,
  measureCodeCollabV3MessageBytes,
  safeParseCodeCollabV3DiffReadResponseForRequest,
  safeParseCodeCollabV3DiffResponseForRequest,
  safeParseCodeCollabV3QueryResponseForRequest,
  safeParseCodeCollabV3ReadResponseForRequest,
  type CodeCollabV3DiffReadRequest,
  type CodeCollabV3DiffReadResponse,
  type CodeCollabV3DiffRequest,
  type CodeCollabV3DiffResponse,
  type CodeCollabV3ErrorResponse,
  type CodeCollabV3QueryRequest,
  type CodeCollabV3QueryResponse,
  type CodeCollabV3ReadRequest,
  type CodeCollabV3ReadResponse,
  type CodeCollabV3RemoteMethod,
} from '@lody/shared/code-collab-v3';
import {
  computeCodeCollabV3IntentDigest,
  isValidPlainStreamsCodeCollabV3ReplyTo,
  splitTopLevelJsonItemByteLengths,
  type CodeCollabV3StreamsProofSigner,
} from './code-collab-v3-streams';
import {
  ManagedDaemonUpgradeOptionsSchema,
  type LoroStreamsWebSocketOptions,
  type ManagedDaemonUpgradeOptions,
} from '@lody/shared';
import { PROVIDER_RATE_LIMITS_REFRESH_CLIENT_BACKSTOP_MS } from '@lody/shared/acp-startup-budget';
import {
  CodeCollabOpenDiffManifestResponseSchema,
  CodeCollabReadBlobResponseSchema,
  type CodeCollabOpenDiffManifestRequest,
  type CodeCollabOpenDiffManifestResponse,
  type CodeCollabReadBlobRequest,
  type CodeCollabReadBlobResponse,
} from '@lody/shared';
import {
  AndroidEmulatorRequestSchema,
  AndroidEmulatorResponseSchema,
  AndroidEmulatorRemoteResponseSchema,
  type AndroidEmulatorRequest,
  type AndroidEmulatorResponse,
  type AndroidEmulatorRemoteResponse,
} from '@lody/shared';
import { getAndroidEmulatorViewerSecretContext } from './rpc-secret';
import {
  LocalProjectGitStateRpcResponseSchema,
  LocalProjectListBranchesRpcResponseSchema as LoroLocalProjectListBranchesRpcResponseSchema,
  SessionLiveStatusResponseSchema as LoroSessionLiveStatusRpcResponseSchema,
  type LocalProjectListBranchesRpcResponse,
} from '@lody/shared/local-machine-rpc';
import {
  SessionWithdrawInputResponseSchema,
  type SessionWithdrawInputResponse,
} from '@lody/shared/local-machine-rpc';
import {
  isE2eeReadQuery,
  isE2eeRemoteControlMethod,
  type E2eeQueryResult,
} from '@lody/shared/e2ee-rpc';
import {
  SessionFileRootIdSchema,
  FileDownloadResponseSchema,
  type FileDownloadRequest,
  type FileDownloadResponse,
} from '@lody/shared';
import {
  ProjectProbeLocalMemberResultSchema,
  type ProjectProbeLocalMemberResult,
} from '@lody/shared';
import { BugReportClientLogSchema, type BugReportClientLog } from '@lody/shared';
import {
  MachineMemoryRepoRequestSchema,
  MachineMemoryRepoResponseSchema,
  MemoryProviderRequestSchema,
  MemoryProviderResponseSchema,
  type MachineMemoryRepoRequest,
  type MachineMemoryRepoResponse,
  type MemoryProviderRequest,
  type MemoryProviderResponse,
} from '@lody/shared';
import {
  IosSimulatorRequestSchema,
  IosSimulatorResponseSchema,
  IosSimulatorRemoteResponseSchema,
  RpcSecretPublicKeyV2Schema,
  MachineGitHostRequestSecretEnvelopeSchema,
  type IosSimulatorRemoteResponse,
  type IosSimulatorRequest,
  type IosSimulatorResponse,
} from '@lody/shared';
import {
  DEFAULT_PREVIEW_CREATE_TIMEOUT_MS,
  PreviewControlProofSchema,
  type PreviewControlProof,
} from '@lody/shared';
import { z } from 'zod';
import {
  remoteAutomationHandshakeSchema,
  remoteAutomationOperationSchema,
  remoteAutomationProofSchema,
  remoteAutomationEncryptedResponseSchema,
  remoteAutomationSecretEnvelopeSchema,
  remoteAutomationRpcResultSchema,
  type RemoteAutomationHandshake,
  type RemoteAutomationOperation,
  type RemoteAutomationProof,
  type RemoteAutomationRpcResult,
  type RemoteAutomationEncryptedResponse,
} from '@lody/shared/automations';
import {
  StreamsClient,
  type HeadStreamOutput,
  type StreamError,
  type StreamPart,
  type StreamsAuthContext,
  type StreamsClientWebSocketOptions,
  type TimeoutConfig,
} from '@loro-dev/streams-client';
import type {
  AgentConfigId,
  CodeCollabV2CheckPathsOk,
  CodeCollabV2CheckPathsRequest,
  CodeCollabV2Error,
  CodeCollabV2InitDirectoryOk,
  CodeCollabV2InitDirectoryRequest,
  CodeCollabV2ListDirOk,
  CodeCollabV2ListDirRequest,
  CodeCollabV2LspUnsupported,
  CodeCollabV2OpenAllChangesDiffRequest,
  CodeCollabV2OpenAllChangesDiffResponse,
  CodeCollabV2OpenCurrentDiffRequest,
  CodeCollabV2OpenCurrentDiffResponse,
  CodeCollabV2SearchFilesOk,
  CodeCollabV2SearchFilesRequest,
  CodeCollabV2OpenTextOk,
  CodeCollabV2OpenTextRequest,
  CodeCollabV2OpenTurnDiffRequest,
  CodeCollabV2OpenTurnDiffResponse,
  CodeCollabV2RefreshTextRequest,
  CodeCollabV2RefreshTextResponse,
  CodeCollabV2RpcResponse,
  CodeCollabV2RpcContentEnvelope,
  CodeCollabV2SaveTextRequest,
  CodeCollabV2SaveTextResponse,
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
  MachinePiExtensionsResponse,
  RpcSecretEnvelopeV2,
  RpcSecretPublicKeyV2,
  PreviewTarget,
  PreviewTargetApproval,
  MachineBugReportResponse,
  MachinePingResponse,
  MachineRestartResponse,
  MachineStatusResponse,
  MachinePreviewControlResponse,
  MachineUpgradeResponse,
  SessionCancelResponse,
  SessionGoalAction,
  SessionGoalResponse,
  SessionTerminateResponse,
  SessionDispatchTurnResponse,
  SessionEditAndResendResponse,
  SessionEditAndResendSpec,
  SessionForkResponse,
  SessionForkSpec,
  SessionGenerateTitleResponse,
  SessionGenerateTitleSpec,
  SessionId,
  SessionHistoryReadQuery,
  SessionSteerResponse,
  SessionPreviewCreateResponse,
  SessionPreviewRevokeResponse,
  SessionPreviewStatusResponse,
  SessionTurnInputConfig,
  SessionHistoryReadResponse,
  SessionHistoryPublication,
  SessionHistorySubscription,
  SessionHistorySubscriptionResponse,
  SessionHistoryWriteOperation,
  SessionHistoryWriteResponse,
  FilePreviewV3Request,
  FilePreviewV3Response,
  SessionDirectoryListRequest,
  SessionDirectoryListResponse,
} from '@lody/shared';
import {
  AgentConfigIdSchema,
  CodeCollabV2CheckPathsOkSchema,
  CodeCollabV2ErrorCodeSchema,
  CodeCollabV2ErrorSchema,
  CodeCollabV2ListDirOkSchema,
  CodeCollabV2RpcContentEnvelopeSchema,
  CodeCollabV2RpcResponseSchema,
  CodeCollabV2SearchFilesOkSchema,
  FILE_PREVIEW_PROTOCOL_VERSION,
  FilePreviewV3ErrorCodeSchema,
  FilePreviewV3ErrorSchema,
  FilePreviewV3ResponseSchema,
  SessionDirectoryListResponseSchema,
  deriveCodeCollabV2ContentKeyBytes,
  deriveCodeCollabV2ContentKeyId,
  LocalProjectControlRequestSchema,
  LocalProjectControlResponseSchema,
  MachineAcpBinaryInstallResponseSchema,
  MachineAcpBinaryProgressMessageSchema,
  MachineAcpBinaryStatusResponseSchema,
  MachineAcpAuthenticateResponseSchema,
  MachineAcpAuthenticationProgressMessageSchema,
  MachineAcpCapabilitiesRefreshResponseSchema,
  MachineProviderRateLimitsRefreshResponseSchema,
  MachinePiExtensionsResponseSchema,
  RpcSecretEnvelopeV2Schema,
  PreviewTargetSchema,
  MachineBugReportResponseSchema,
  MachinePingResponseSchema,
  MachineRestartResponseSchema,
  MachineStatusResponseSchema,
  MachinePreviewControlResponseSchema,
  MachineUpgradeResponseSchema,
  SessionCancelResponseSchema,
  SessionTerminateResponseSchema,
  SessionDispatchTurnResponseSchema,
  matchedSessionQueueResponse,
  SessionQueueOperationSchema,
  SessionQueueOperationResponseSchema,
  type SessionQueueOperation,
  type SessionQueueOperationResponse,
  SessionEditAndResendResponseSchema,
  SessionEditAndResendSpecSchema,
  SessionForkResponseSchema,
  SessionForkSpecSchema,
  SessionGenerateTitleResponseSchema,
  SessionGenerateTitleSpecSchema,
  SessionIdSchema,
  sessionEditAndResendFailure,
  sessionForkFailure,
  sessionGenerateTitleFailure,
  SessionSteerResponseSchema,
  SessionGoalResponseSchema,
  SESSION_GOAL_ACTIONS,
  SessionPreviewCreateResponseSchema,
  SessionPreviewRevokeResponseSchema,
  SessionPreviewStatusResponseSchema,
  SessionHistoryReadResponseSchema,
  SessionHistorySubscriptionSchema,
  SessionHistorySubscriptionResponseSchema,
  SESSION_HISTORY_SUBSCRIPTION_TIMEOUT_MS,
  SessionHistoryReadQuerySchema,
  SessionHistoryWriteResponseSchema,
  SessionHistoryWriteOperationSchema,
  SorbetRemoteControlResponseSchema,
  type SorbetRemoteControlResponse,
  MachineGitHostRemoteControlResponseSchema,
  type MachineGitHostRemoteControlResponse,
  MachineBotRequestsRemoteControlResponseSchema,
  type MachineBotRequestsRemoteControlResponse,
  MachineBotTriggersRemoteControlResponseSchema,
  type MachineBotTriggersRemoteControlResponse,
  AgentConfigExchangeParamsSchema,
  AgentConfigRpcResultSchema,
  type AgentConfigControlOperation,
  type AgentConfigControlResult,
  type AgentConfigExchangeParams,
  type AgentConfigRpcResult,
} from '@lody/shared';
import {
  encryptRpcSecret,
  getIosSimulatorViewerSecretContext,
  getAutomationResponseSecretContext,
  type RpcSecretRecipient,
  getMachineAcpAuthenticationInputSecretContext,
  getMachineAcpAuthorizationCodeSecretContext,
} from './rpc-secret';
import type {
  LoroStreamsLiveModeDiagnostics,
  LoroStreamsLiveRequestMode,
  LoroStreamsLiveTransport,
} from './live-mode-policy';
import { requestSealedAgentConfig } from './agent-config-exchange';
import { LoroStreamsLiveModePolicy } from './live-mode-policy';
import {
  isTransientGatewayStatus,
  TRANSIENT_GATEWAY_RETRY_DELAYS_MS,
  transientGatewayRetryDelayMs,
} from '@lody/shared/transient-gateway';

const JSON_RPC_VERSION = '2.0';
export const LORO_STREAMS_RPC_VERSION = '1';
export const LORO_STREAMS_RPC_RETENTION_SECONDS = 86400;

// Default idle watchdog for live reads. The Streams protocol has servers close
// live connections roughly every ~60s (for CDN collapsing) and always emit an
// `up_to_date` control event on connect, so a healthy live read is never silent
// for this long. Firing here means the connection stalled; we reconnect. See
// `liveIdleTimeoutMs` on `createLoroStreamsJsonStreamClient`.
export const DEFAULT_LIVE_IDLE_TIMEOUT_MS = 120_000;
export const DEFAULT_LORO_STREAMS_RPC_CONNECT_TIMEOUT_MS = 30_000;
const LIVE_RECREATED_STREAM_HEAD_PROBE_MIN_INTERVAL_MS = 5_000;
const LONG_POLL_RECREATED_STREAM_HEAD_PROBE_MIN_INTERVAL_MS = 30_000;

// Wire-protocol error codes shared between server and clients. Treat as a
// stable contract: clients pattern-match `code` to render localized messages
// and decide retry behavior, so changes here ripple to every consumer.
export const LORO_STREAMS_RPC_ERROR_CODES = {
  rpcVersionMismatch: 'rpc_version_mismatch',
  methodUnavailable: 'method_unavailable',
  internalError: 'internal_error',
} as const;
export type LoroStreamsRpcErrorCode =
  (typeof LORO_STREAMS_RPC_ERROR_CODES)[keyof typeof LORO_STREAMS_RPC_ERROR_CODES];

/** A handler rejection with a stable wire code and content-free, local-only context. */
export class LoroStreamsRpcHandlerError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly context?: Readonly<Record<string, string>>
  ) {
    super(message);
    this.name = 'LoroStreamsRpcHandlerError';
  }
}

/** Client-side provenance only. These fields are never added to a wire history result. */
export type SessionHistoryRpcFailure = {
  readonly source: 'transport' | 'remote' | 'protocol';
  readonly code: string;
  readonly requestId: string;
  readonly machineId: string;
};
export type SessionHistoryRpcReadResponse = SessionHistoryReadResponse & {
  readonly rpcFailure?: SessionHistoryRpcFailure;
};
export type SessionHistoryRpcWriteResponse = SessionHistoryWriteResponse & {
  readonly rpcFailure?: SessionHistoryRpcFailure;
};

export const LORO_RPC_REQUEST_STREAM_SEGMENT = 'rpc:req';
export const LORO_RPC_RESPONSE_STREAM_SEGMENT = 'rpc:res';

export const getLoroMachineRpcRequestStreamId = (workspaceId: string, machineId: string): string =>
  `${workspaceId}:${LORO_RPC_REQUEST_STREAM_SEGMENT}:${machineId}`;

export const getLoroMachineRpcResponseStreamId = (workspaceId: string, machineId: string): string =>
  `${workspaceId}:${LORO_RPC_RESPONSE_STREAM_SEGMENT}:${machineId}`;

export const getLoroWorkspaceRpcResponseStreamId = (workspaceId: string): string =>
  `${workspaceId}:${LORO_RPC_RESPONSE_STREAM_SEGMENT}`;

export const normalizeLoroGatewayBaseUrl = (baseUrl?: string | null): string => {
  const trimmed = baseUrl?.trim();
  if (!trimmed) {
    throw new Error('Loro Streams gateway base URL must be provided by the platform adapter');
  }
  return trimmed.replace(/\/+$/g, '');
};

export const LoroStreamsRpcMethodSchema = z.enum([
  'machine/status',
  'machine/preview-control',
  'machine/automation-control',
  'session/automation-control',
  'ios-simulator/control',
  'android-emulator/control',
  'machine/ping',
  'machine/restart',
  'machine/upgrade',
  'machine/provider-rate-limits-refresh',
  'machine/acp-capabilities-refresh',
  'machine/acp-capabilities-refresh-cancel',
  'machine/acp-authenticate',
  'machine/sorbet-control',
  'machine/git-host-control',
  'machine/bot-triggers',
  'machine/bot-requests',
  'machine/agent-config',
  'machine/acp-binary-status',
  'machine/acp-binary-install',
  'machine/memory',
  'machine/memory-repo',
  'machine/pi-extensions',
  'machine/bug-report',
  'code-collab/open-text',
  'code-collab/refresh-text',
  'code-collab/save-text',
  'code-collab/open-diff-manifest',
  'code-collab/read-blob',
  'code-collab/open-current-diff',
  'code-collab/open-all-changes-diff',
  'code-collab/open-turn-diff',
  'code-collab/init-directory',
  'code-collab/search-files',
  'code-collab/list-dir',
  'code-collab/check-paths',
  'code-collab/lsp-definition',
  'code-collab/lsp-references',
  'code-collab/v3-query',
  'code-collab/v3-read',
  'code-collab/v3-diff',
  'code-collab/v3-diff-read',
  'code-collab/v3-save',
  // File Preview v3. Deliberately outside the `code-collab/` namespace: it is a
  // plain read and must never activate Code Collab on the machine.
  'file/preview',
  'file/download-chunk',
  // One folder of the session's own workspace; same envelope and owner check as file/preview.
  'file/list-dir',
  'session/cancel',
  'session/live-status',
  'session/withdraw-input',
  'session/steer',
  'session/goal',
  'session/terminate',
  'session/fork',
  'session/generate-title',
  'session/edit-and-resend',
  'session/queue-operation',
  'session/dispatch-turn',
  'session/history-read',
  'session/history-subscribe',
  'session/history-unsubscribe',
  'session/history-write',
  'session/preview-create',
  'session/preview-revoke',
  'session/preview-status',
  'project/probe-local-member',
  'local-project/git-state',
  'local-project/list-branches',
  'local-project/control',
]);

export type LoroStreamsRpcMethod = z.infer<typeof LoroStreamsRpcMethodSchema>;
type RpcAgentConfigCliType = MachineAcpCapabilitiesRefreshResponse['cliType'];

export const LoroStreamsRpcErrorSchema = z
  .object({
    code: z.string().trim().min(1),
    message: z.string().trim().min(1),
    data: z.unknown().optional(),
  })
  .strict();

const BaseRpcRequestSchema = z
  .object({
    jsonrpc: z.literal(JSON_RPC_VERSION),
    id: z.string().trim().min(1),
    method: LoroStreamsRpcMethodSchema,
    rpcVersion: z.string().trim().min(1),
    machineId: z.string().trim().min(1),
    workspaceId: z.string().trim().min(1),
    replyTo: z.string().trim().min(1),
    sentAt: z.number().finite().nonnegative(),
    expiresAt: z.number().finite().positive(),
  })
  .strict();

export const LoroMachineStatusRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('machine/status'),
  params: z
    .object({
      includeDisk: z.literal(true).optional(),
      includeDaemonUpdate: z.literal(true).optional(),
    })
    .strict(),
}).strict();

export const LoroMachinePreviewControlRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('machine/preview-control'),
  params: z.object({}).strict(),
}).strict();

export const LoroMachineAutomationControlRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('machine/automation-control'),
  params: z.object({}).strict(),
}).strict();

export const LoroSessionAutomationControlRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('session/automation-control'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();
export const LoroSessionAutomationControlPayloadSchema = z
  .object({
    sessionId: z.string().min(1).max(512),
    requesterUserId: z.string().min(1).max(512),
    operation: remoteAutomationOperationSchema,
    proof: remoteAutomationProofSchema,
    responseKey: RpcSecretPublicKeyV2Schema,
  })
  .strict();

export const LoroMachinePingRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('machine/ping'),
  params: z
    .object({
      requestId: z.string().trim().min(1),
    })
    .strict(),
}).strict();

export const LoroMachineRestartRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('machine/restart'),
  params: z
    .object({
      restoreMachineId: z.string().trim().min(1).optional(),
      requesterUserId: z.string().trim().min(1),
      requestToken: z.string().trim().min(1),
      requestId: z.string().trim().min(1),
    })
    .strict(),
}).strict();

export const LoroMachineUpgradeRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('machine/upgrade'),
  params: z
    .object({
      requesterUserId: z.string().trim().min(1),
      requestToken: z.string().trim().min(1),
      requestId: z.string().trim().min(1),
      targetVersion: z.string().trim().min(1).optional(),
      upgrade: ManagedDaemonUpgradeOptionsSchema.optional(),
    })
    .strict(),
}).strict();

export const LoroMachineProviderRateLimitsRefreshRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('machine/provider-rate-limits-refresh'),
  params: z.object({ configId: AgentConfigIdSchema }).strict(),
}).strict();

export const LoroMachineAcpCapabilitiesRefreshRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('machine/acp-capabilities-refresh'),
  params: z
    .object({
      configId: AgentConfigIdSchema,
      force: z.boolean().optional(),
      readModelOptions: z.literal(true).optional(),
    })
    .strict(),
}).strict();

export const LoroMachineAcpCapabilitiesRefreshCancelRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('machine/acp-capabilities-refresh-cancel'),
  params: z
    .object({
      requestId: z.string().trim().min(1),
    })
    .strict(),
}).strict();

export const LoroMachineAcpAuthenticateRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('machine/acp-authenticate'),
  params: z.discriminatedUnion('action', [
    z
      .object({
        requestId: z.string().trim().min(1).max(1024),
        action: z.literal('start'),
        configId: AgentConfigIdSchema,
        methodId: z.string().trim().min(1).max(1024).optional(),
        /** Always 2; a request without it is refused with an update message. */
        rpcSecretVersion: z.literal(2).optional(),
      })
      .strict(),
    z
      .object({
        requestId: z.string().trim().min(1).max(1024),
        action: z.literal('cancel'),
        authenticationRequestId: z.string().trim().min(1).max(1024),
      })
      .strict(),
    z
      .object({
        requestId: z.string().trim().min(1).max(1024),
        action: z.literal('submit-code'),
        authenticationRequestId: z.string().trim().min(1).max(1024),
        authorizationCodeEnvelope: RpcSecretEnvelopeV2Schema,
      })
      .strict(),
    z
      .object({
        requestId: z.string().trim().min(1).max(1024),
        action: z.literal('submit-input'),
        authenticationRequestId: z.string().trim().min(1).max(1024),
        interactionId: z.string().trim().min(1).max(1024),
        authenticationInputEnvelope: RpcSecretEnvelopeV2Schema,
      })
      .strict(),
  ]),
}).strict();

const createSealedControlRpcParamsSchema = (
  envelopeSchema:
    | typeof RpcSecretEnvelopeV2Schema
    | typeof MachineGitHostRequestSecretEnvelopeSchema
) =>
  z.discriminatedUnion('action', [
    z
      .object({
        action: z.literal('prepare'),
        requestId: z.string().uuid(),
        /** Always 2; a request without it is refused with an update message. */
        rpcSecretVersion: z.literal(2).optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal('execute'),
        requestId: z.string().uuid(),
        runtimeNonce: z.string().uuid(),
        operationEnvelope: envelopeSchema,
        responseKey: RpcSecretPublicKeyV2Schema,
      })
      .strict(),
  ]);

export const SEALED_CONTROL_RESPONSE_SCHEMAS = {
  'machine/sorbet-control': SorbetRemoteControlResponseSchema,
  'machine/git-host-control': MachineGitHostRemoteControlResponseSchema,
  'machine/bot-triggers': MachineBotTriggersRemoteControlResponseSchema,
  'machine/bot-requests': MachineBotRequestsRemoteControlResponseSchema,
} as const;

export type SealedControlRpcMethod = keyof typeof SEALED_CONTROL_RESPONSE_SCHEMAS;
export type SealedControlRpcResponseType<
  M extends SealedControlRpcMethod = SealedControlRpcMethod,
> = `${M}_response`;
export type SealedControlRpcResponseMap = {
  [M in SealedControlRpcMethod]: z.infer<(typeof SEALED_CONTROL_RESPONSE_SCHEMAS)[M]>;
};

export const isSealedControlRpcMethod = (method: string): method is SealedControlRpcMethod =>
  Object.hasOwn(SEALED_CONTROL_RESPONSE_SCHEMAS, method);

const SealedControlRpcParamsSchema = createSealedControlRpcParamsSchema(RpcSecretEnvelopeV2Schema);
const GitHostSealedControlRpcParamsSchema = createSealedControlRpcParamsSchema(
  MachineGitHostRequestSecretEnvelopeSchema
);
export type SealedControlRpcParams = z.infer<typeof SealedControlRpcParamsSchema>;

/**
 * A sealed control request (Sorbet, Git host, Bot connectors) that the machine refused
 * or that never reached it. `error` is the RPC error code and `message` its text, so
 * callers can say why instead of reporting a generic preparation failure.
 */
export type SealedControlRpcFailure = {
  type: SealedControlRpcResponseType;
  machineId: string;
  success: false;
  /** Absent, so `response.action` narrows a sealed control response without a guard. */
  action?: never;
  error: string;
  message: string;
};

export const LoroMachineSorbetControlRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('machine/sorbet-control'),
  params: SealedControlRpcParamsSchema,
}).strict();

export const LoroMachineGitHostControlRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('machine/git-host-control'),
  params: GitHostSealedControlRpcParamsSchema,
}).strict();

export const LoroMachineBotTriggersRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('machine/bot-triggers'),
  params: SealedControlRpcParamsSchema,
}).strict();

export const LoroMachineBotRequestsRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('machine/bot-requests'),
  params: SealedControlRpcParamsSchema,
}).strict();

/** Ordinary workspaces send only the sealed exchange; a plain operation does not parse here. */
export const LoroMachineAgentConfigRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('machine/agent-config'),
  params: AgentConfigExchangeParamsSchema,
}).strict();

export const LoroMachineAcpBinaryStatusRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('machine/acp-binary-status'),
  params: z
    .object({
      agentType: z.string().trim().min(1),
      includeRuntimeUpdate: z.literal(true).optional(),
    })
    .strict(),
}).strict();

export const LoroMachineAcpBinaryInstallRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('machine/acp-binary-install'),
  params: z
    .object({
      agentType: z.string().trim().min(1),
    })
    .strict(),
}).strict();

export const LoroMemoryProviderRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('machine/memory'),
  params: MemoryProviderRequestSchema,
}).strict();

export const LoroMemoryRepoRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('machine/memory-repo'),
  params: MachineMemoryRepoRequestSchema,
}).strict();

export const LoroMachinePiExtensionsRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('machine/pi-extensions'),
  params: z
    .object({
      configId: AgentConfigIdSchema.optional(),
    })
    .strict(),
}).strict();

export const LoroMachineBugReportRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('machine/bug-report'),
  params: z
    .object({
      description: z.string().trim().min(1),
      reporterUserId: z.string().trim().min(1),
      requestToken: z.string().trim().min(1),
      clientLog: BugReportClientLogSchema.optional(),
    })
    .strict(),
}).strict();

export const LoroCodeCollabV2OpenTextRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('code-collab/open-text'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

export const LoroCodeCollabV2RefreshTextRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('code-collab/refresh-text'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

export const LoroCodeCollabV2SaveTextRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('code-collab/save-text'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

export const LoroCodeCollabOpenDiffManifestRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('code-collab/open-diff-manifest'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

export const LoroCodeCollabReadBlobRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('code-collab/read-blob'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

export const LoroCodeCollabV2OpenCurrentDiffRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('code-collab/open-current-diff'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

export const LoroCodeCollabV2OpenAllChangesDiffRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('code-collab/open-all-changes-diff'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

export const LoroCodeCollabV2OpenTurnDiffRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('code-collab/open-turn-diff'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

export const LoroCodeCollabV2InitDirectoryRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('code-collab/init-directory'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

export const LoroCodeCollabV2SearchFilesRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('code-collab/search-files'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

export const LoroCodeCollabV2ListDirRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('code-collab/list-dir'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

export const LoroCodeCollabV2CheckPathsRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('code-collab/check-paths'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

export const CodeCollabV2LspRpcParamsSchema = z
  .object({
    rootId: SessionFileRootIdSchema.optional(),
    sessionId: z.string().trim().min(1),
    path: z.string().min(1),
    line: z.number().int().nonnegative().optional(),
    character: z.number().int().nonnegative().optional(),
  })
  .strict();

export const LoroCodeCollabV2LspDefinitionRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('code-collab/lsp-definition'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

export const LoroCodeCollabV2LspReferencesRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('code-collab/lsp-references'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

export const LoroCodeCollabV3QueryRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('code-collab/v3-query'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

export const LoroCodeCollabV3ReadRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('code-collab/v3-read'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

export const LoroCodeCollabV3DiffRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('code-collab/v3-diff'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

export const LoroCodeCollabV3DiffReadRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('code-collab/v3-diff-read'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

export const LoroCodeCollabV3SaveRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('code-collab/v3-save'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

/**
 * File Preview v3 reuses the owner-session-scoped encrypted content envelope: the
 * requested path and returned bytes are user content and must not sit in the
 * clear on the Streams plane, and the envelope's owner binding is what the
 * machine authorizes against. The envelope is transport, not Code Collab state.
 */
export const LoroFileDownloadRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('file/download-chunk'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

export const LoroFilePreviewRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('file/preview'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

export const LoroFileListDirRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('file/list-dir'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

/**
 * Methods whose params/results travel inside the encrypted owner-session
 * envelope. Every encrypt, decrypt, and error-decode site must consult this —
 * the previous `method.startsWith('code-collab/')` checks silently excluded any
 * new method that reuses the envelope.
 */
export const isOwnerScopedEncryptedRpcMethod = (method: string): boolean =>
  (method.startsWith('code-collab/') && method !== 'code-collab/v3-context') ||
  method === 'session/automation-control' ||
  method === 'file/preview' ||
  method === 'file/download-chunk' ||
  method === 'file/list-dir' ||
  method === 'session/history-read' ||
  method === 'session/history-subscribe' ||
  method === 'session/history-unsubscribe' ||
  method === 'session/history-write';

export const LoroSessionCancelRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('session/cancel'),
  params: z
    .object({
      sessionId: SessionIdSchema,
      turnId: z.string().trim().min(1),
      cancelId: z.string().uuid().optional(),
      pauseInbox: z.boolean().optional(),
      subagentTaskId: z.string().trim().min(1).optional(),
    })
    .strict(),
}).strict();

export const LoroSessionLiveStatusRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('session/live-status'),
  params: z
    .object({
      sessionId: z.string().trim().min(1),
      includeActivity: z.literal(true).optional(),
    })
    .strict(),
}).strict();

export const LoroSessionWithdrawInputRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('session/withdraw-input'),
  params: z
    .object({
      sessionId: z.string().trim().min(1),
      userTurnId: z.string().trim().min(1),
      requesterSessionId: z.string().trim().min(1),
      userId: z.string().trim().min(1),
    })
    .strict(),
}).strict();

export const LoroSessionGoalRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('session/goal'),
  params: z
    .object({
      sessionId: z.string().trim().min(1),
      action: z.enum(SESSION_GOAL_ACTIONS),
      objective: z.string().trim().min(1).optional(),
      userId: z.string().trim().min(1),
    })
    .strict(),
}).strict();

export const LoroSessionSteerRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('session/steer'),
  params: z
    .object({
      sessionId: z.string().trim().min(1),
      expectedTurnId: z.string().trim().min(1),
      userTurnId: z.string().trim().min(1),
      userId: z.string().trim().min(1),
      timestamp: z.string().trim().min(1),
      inputConfig: z.record(z.string(), z.unknown()),
    })
    .strict(),
}).strict();

export const LoroSessionTerminateRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('session/terminate'),
  params: z
    .object({
      sessionId: z.string().trim().min(1),
    })
    .strict(),
}).strict();

export const LoroSessionForkRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('session/fork'),
  params: SessionForkSpecSchema,
}).strict();

export const LoroSessionGenerateTitleRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('session/generate-title'),
  params: SessionGenerateTitleSpecSchema,
}).strict();

export const LoroSessionEditAndResendRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('session/edit-and-resend'),
  params: SessionEditAndResendSpecSchema,
}).strict();

export const LoroSessionQueueRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('session/queue-operation'),
  params: SessionQueueOperationSchema,
}).strict();

/**
 * Fast-path dispatch of a user turn: carries the full turn input so the
 * machine can start executing before the session-doc history CRDT syncs.
 * The session doc remains the durable source of truth; this request is an
 * accelerator and must stay idempotent by `userTurnId`. Callers keep the
 * timeout (== expiresAt window) short so a machine restart does not replay
 * stale dispatches from the request stream.
 */
export const LoroSessionDispatchTurnRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('session/dispatch-turn'),
  params: z
    .object({
      sessionId: SessionIdSchema,
      userTurnId: z.string().trim().min(1),
      userId: z.string().trim().min(1),
      timestamp: z.string().trim().min(1),
      inputOrigin: z.enum(['human', 'agent']).optional(),
      // Opaque at the transport layer; the server normalizes it with
      // `normalizeSessionTurnInputConfig` before handing it to the CLI, the
      // same guard used for turn input configs read from CRDT history.
      inputConfig: z.record(z.string(), z.unknown()),
    })
    .strict(),
}).strict();

/** Roost history payloads are encrypted with the owner-session envelope. */
export const LoroSessionHistoryReadRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('session/history-read'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

const LoroSessionHistorySubscriptionRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.enum(['session/history-subscribe', 'session/history-unsubscribe']),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

export const LoroSessionHistoryWriteRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('session/history-write'),
  params: CodeCollabV2RpcContentEnvelopeSchema,
}).strict();

export const SessionHistoryReadRpcPayloadSchema = z
  .object({
    sessionId: SessionIdSchema,
    query: SessionHistoryReadQuerySchema,
    readProof: z.string().min(1).max(8192).optional(),
  })
  .strict();

export const SessionHistorySubscriptionRpcPayloadSchema = z
  .object({
    sessionId: SessionIdSchema,
    readProof: z.string().min(1).max(8192),
    subscription: SessionHistorySubscriptionSchema,
  })
  .strict();

export const SessionHistoryWriteRpcPayloadSchema = z
  .object({
    sessionId: SessionIdSchema,
    writeProof: z.string().min(1).max(8192).optional(),
    operation: SessionHistoryWriteOperationSchema,
    payload: z.record(z.string(), z.unknown()),
  })
  .strict();

export const LoroSessionPreviewCreateRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('session/preview-create'),
  params: z
    .object({
      sessionId: z.string().trim().min(1),
      requestedByUserId: z.string().trim().min(1),
      proof: PreviewControlProofSchema.optional(),
      target: PreviewTargetSchema,
      approval: z
        .object({
          source: z.enum(['browser_address', 'share_action']),
          targetClass: z.literal('loopback'),
          target: PreviewTargetSchema,
          confirmedByUserId: z.string().trim().min(1),
          confirmedAt: z.number().int().nonnegative(),
        })
        .strict(),
      restart: z.boolean().optional(),
    })
    .strict(),
}).strict();

export const LoroIosSimulatorRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('ios-simulator/control'),
  params: IosSimulatorRequestSchema.extend({
    proof: PreviewControlProofSchema,
    responseKey: RpcSecretPublicKeyV2Schema,
  }).strict(),
}).strict();

export const LoroAndroidEmulatorRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('android-emulator/control'),
  params: AndroidEmulatorRequestSchema.extend({
    proof: PreviewControlProofSchema,
    responseKey: RpcSecretPublicKeyV2Schema,
  }).strict(),
}).strict();

export const LoroSessionPreviewStatusRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('session/preview-status'),
  params: z
    .object({
      sessionId: z.string().trim().min(1),
      requestedByUserId: z.string().trim().min(1),
      proof: PreviewControlProofSchema.optional(),
      renewEndpointId: z.string().trim().min(1).optional(),
    })
    .strict(),
}).strict();

export const LoroSessionPreviewRevokeRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('session/preview-revoke'),
  params: z
    .object({
      sessionId: z.string().trim().min(1),
      requestedByUserId: z.string().trim().min(1),
      proof: PreviewControlProofSchema.optional(),
      reason: z.string().trim().min(1).optional(),
      stopProcess: z.boolean().optional(),
    })
    .strict(),
}).strict();

export const LoroProjectProbeLocalMemberRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('project/probe-local-member'),
  params: z
    .object({
      localProjectId: z.string().trim().min(1),
      requestedByUserId: z.string().trim().min(1),
    })
    .strict(),
}).strict();

export const LoroLocalProjectGitStateRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('local-project/git-state'),
  params: z
    .object({
      localProjectId: z.string().trim().min(1),
      requestedByUserId: z.string().trim().min(1),
    })
    .strict(),
}).strict();

export const LoroLocalProjectListBranchesRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('local-project/list-branches'),
  params: z
    .object({
      localProjectId: z.string().trim().min(1),
      requestedByUserId: z.string().trim().min(1),
      query: z.string().max(256).optional(),
      limit: z.number().int().min(1).max(200).optional(),
      cursor: z.string().trim().min(1).max(512).optional(),
    })
    .strict(),
}).strict();

export const LoroLocalProjectControlRpcRequestSchema = BaseRpcRequestSchema.extend({
  method: z.literal('local-project/control'),
  params: z
    .object({
      request: LocalProjectControlRequestSchema,
    })
    .strict(),
}).strict();

export const LoroStreamsRpcRequestSchema = z.discriminatedUnion('method', [
  LoroMachineStatusRpcRequestSchema,
  LoroMachinePreviewControlRpcRequestSchema,
  LoroMachineAutomationControlRpcRequestSchema,
  LoroSessionAutomationControlRpcRequestSchema,
  LoroMachinePingRpcRequestSchema,
  LoroMachineRestartRpcRequestSchema,
  LoroMachineUpgradeRpcRequestSchema,
  LoroMachineProviderRateLimitsRefreshRpcRequestSchema,
  LoroMachineAcpCapabilitiesRefreshRpcRequestSchema,
  LoroMachineAcpCapabilitiesRefreshCancelRpcRequestSchema,
  LoroMachineAcpAuthenticateRpcRequestSchema,
  LoroMachineSorbetControlRpcRequestSchema,
  LoroMachineGitHostControlRpcRequestSchema,
  LoroMachineBotTriggersRpcRequestSchema,
  LoroMachineBotRequestsRpcRequestSchema,
  LoroMachineAgentConfigRpcRequestSchema,
  LoroMachineAcpBinaryStatusRpcRequestSchema,
  LoroMachineAcpBinaryInstallRpcRequestSchema,
  LoroMemoryProviderRpcRequestSchema,
  LoroMemoryRepoRpcRequestSchema,
  LoroMachinePiExtensionsRpcRequestSchema,
  LoroMachineBugReportRpcRequestSchema,
  LoroCodeCollabV2OpenTextRpcRequestSchema,
  LoroCodeCollabV2RefreshTextRpcRequestSchema,
  LoroCodeCollabV2SaveTextRpcRequestSchema,
  LoroCodeCollabOpenDiffManifestRpcRequestSchema,
  LoroCodeCollabReadBlobRpcRequestSchema,
  LoroCodeCollabV2OpenCurrentDiffRpcRequestSchema,
  LoroCodeCollabV2OpenAllChangesDiffRpcRequestSchema,
  LoroCodeCollabV2OpenTurnDiffRpcRequestSchema,
  LoroCodeCollabV2InitDirectoryRpcRequestSchema,
  LoroCodeCollabV2SearchFilesRpcRequestSchema,
  LoroCodeCollabV2ListDirRpcRequestSchema,
  LoroCodeCollabV2CheckPathsRpcRequestSchema,
  LoroCodeCollabV2LspDefinitionRpcRequestSchema,
  LoroCodeCollabV2LspReferencesRpcRequestSchema,
  LoroCodeCollabV3QueryRpcRequestSchema,
  LoroCodeCollabV3ReadRpcRequestSchema,
  LoroCodeCollabV3DiffRpcRequestSchema,
  LoroCodeCollabV3DiffReadRpcRequestSchema,
  LoroCodeCollabV3SaveRpcRequestSchema,
  LoroFilePreviewRpcRequestSchema,
  LoroFileDownloadRpcRequestSchema,
  LoroFileListDirRpcRequestSchema,
  LoroSessionCancelRpcRequestSchema,
  LoroSessionLiveStatusRpcRequestSchema,
  LoroSessionWithdrawInputRpcRequestSchema,
  LoroSessionSteerRpcRequestSchema,
  LoroSessionGoalRpcRequestSchema,
  LoroSessionTerminateRpcRequestSchema,
  LoroSessionForkRpcRequestSchema,
  LoroSessionGenerateTitleRpcRequestSchema,
  LoroSessionEditAndResendRpcRequestSchema,
  LoroSessionQueueRpcRequestSchema,
  LoroSessionDispatchTurnRpcRequestSchema,
  LoroSessionHistoryReadRpcRequestSchema,
  LoroSessionHistorySubscriptionRpcRequestSchema,
  LoroSessionHistoryWriteRpcRequestSchema,
  LoroSessionPreviewCreateRpcRequestSchema,
  LoroSessionPreviewRevokeRpcRequestSchema,
  LoroSessionPreviewStatusRpcRequestSchema,
  LoroIosSimulatorRpcRequestSchema,
  LoroAndroidEmulatorRpcRequestSchema,
  LoroProjectProbeLocalMemberRpcRequestSchema,
  LoroLocalProjectGitStateRpcRequestSchema,
  LoroLocalProjectListBranchesRpcRequestSchema,
  LoroLocalProjectControlRpcRequestSchema,
]);

export {
  LoroLocalProjectListBranchesRpcResponseSchema,
  LoroSessionLiveStatusRpcResponseSchema,
  type LocalProjectListBranchesRpcResponse,
};

export const LoroLocalProjectGitStateRpcResponseSchema = LocalProjectGitStateRpcResponseSchema;

const BaseRpcResponseSchema = z
  .object({
    jsonrpc: z.literal(JSON_RPC_VERSION),
    id: z.string().trim().min(1),
    method: LoroStreamsRpcMethodSchema,
    rpcVersion: z.string().trim().min(1),
    machineId: z.string().trim().min(1),
    result: z.unknown().optional(),
    error: LoroStreamsRpcErrorSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const hasResult = value.result !== undefined;
    const hasError = value.error !== undefined;
    if (hasResult === hasError) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'RPC response must contain exactly one of result or error',
      });
    }
  });

export const LoroStreamsRpcResponseSchema = BaseRpcResponseSchema;

export type LoroMachineStatusRpcRequest = z.infer<typeof LoroMachineStatusRpcRequestSchema>;
export type LoroMachinePingRpcRequest = z.infer<typeof LoroMachinePingRpcRequestSchema>;
export type LoroMachineRestartRpcRequest = z.infer<typeof LoroMachineRestartRpcRequestSchema>;
export type LoroMachineUpgradeRpcRequest = z.infer<typeof LoroMachineUpgradeRpcRequestSchema>;
export type LoroMachineAcpCapabilitiesRefreshRpcRequest = z.infer<
  typeof LoroMachineAcpCapabilitiesRefreshRpcRequestSchema
>;
export type LoroMachineAcpCapabilitiesRefreshCancelRpcRequest = z.infer<
  typeof LoroMachineAcpCapabilitiesRefreshCancelRpcRequestSchema
>;
export type LoroMachineAcpAuthenticateRpcRequest = z.infer<
  typeof LoroMachineAcpAuthenticateRpcRequestSchema
>;
export type LoroMachineAcpBinaryStatusRpcRequest = z.infer<
  typeof LoroMachineAcpBinaryStatusRpcRequestSchema
>;
export type LoroMachineAcpBinaryInstallRpcRequest = z.infer<
  typeof LoroMachineAcpBinaryInstallRpcRequestSchema
>;
export type LoroMachinePiExtensionsRpcRequest = z.infer<
  typeof LoroMachinePiExtensionsRpcRequestSchema
>;
export type LoroMachineBugReportRpcRequest = z.infer<typeof LoroMachineBugReportRpcRequestSchema>;
export type LoroCodeCollabV2OpenTextRpcRequest = z.infer<
  typeof LoroCodeCollabV2OpenTextRpcRequestSchema
>;
export type LoroCodeCollabV2RefreshTextRpcRequest = z.infer<
  typeof LoroCodeCollabV2RefreshTextRpcRequestSchema
>;
export type LoroCodeCollabV2SaveTextRpcRequest = z.infer<
  typeof LoroCodeCollabV2SaveTextRpcRequestSchema
>;
export type LoroCodeCollabV2OpenCurrentDiffRpcRequest = z.infer<
  typeof LoroCodeCollabV2OpenCurrentDiffRpcRequestSchema
>;
export type LoroCodeCollabV2OpenTurnDiffRpcRequest = z.infer<
  typeof LoroCodeCollabV2OpenTurnDiffRpcRequestSchema
>;
export type LoroCodeCollabV2InitDirectoryRpcRequest = z.infer<
  typeof LoroCodeCollabV2InitDirectoryRpcRequestSchema
>;
export type CodeCollabV2LspRpcParams = z.infer<typeof CodeCollabV2LspRpcParamsSchema>;
export type LoroCodeCollabV2LspDefinitionRpcRequest = z.infer<
  typeof LoroCodeCollabV2LspDefinitionRpcRequestSchema
>;
export type LoroCodeCollabV2LspReferencesRpcRequest = z.infer<
  typeof LoroCodeCollabV2LspReferencesRpcRequestSchema
>;
export type LoroFilePreviewRpcRequest = z.infer<typeof LoroFilePreviewRpcRequestSchema>;
export type LoroSessionCancelRpcRequest = z.infer<typeof LoroSessionCancelRpcRequestSchema>;
export type LoroSessionLiveStatusRpcRequest = z.infer<typeof LoroSessionLiveStatusRpcRequestSchema>;
export type LoroSessionWithdrawInputRpcRequest = z.infer<
  typeof LoroSessionWithdrawInputRpcRequestSchema
>;
export type LoroSessionTerminateRpcRequest = z.infer<typeof LoroSessionTerminateRpcRequestSchema>;
export type LoroSessionForkRpcRequest = z.infer<typeof LoroSessionForkRpcRequestSchema>;
export type LoroSessionGenerateTitleRpcRequest = z.infer<
  typeof LoroSessionGenerateTitleRpcRequestSchema
>;
export type LoroSessionEditAndResendRpcRequest = z.infer<
  typeof LoroSessionEditAndResendRpcRequestSchema
>;
export type LoroSessionHistoryReadRpcRequest = z.infer<
  typeof LoroSessionHistoryReadRpcRequestSchema
>;
export type LoroSessionHistoryWriteRpcRequest = z.infer<
  typeof LoroSessionHistoryWriteRpcRequestSchema
>;
export type LoroSessionPreviewCreateRpcRequest = z.infer<
  typeof LoroSessionPreviewCreateRpcRequestSchema
>;
export type LoroSessionPreviewRevokeRpcRequest = z.infer<
  typeof LoroSessionPreviewRevokeRpcRequestSchema
>;
export type LoroLocalProjectGitStateRpcRequest = z.infer<
  typeof LoroLocalProjectGitStateRpcRequestSchema
>;
export type LoroLocalProjectListBranchesRpcRequest = z.infer<
  typeof LoroLocalProjectListBranchesRpcRequestSchema
>;
export type LoroLocalProjectControlRpcRequest = z.infer<
  typeof LoroLocalProjectControlRpcRequestSchema
>;
export type LoroStreamsRpcRequest = z.infer<typeof LoroStreamsRpcRequestSchema>;
export type LoroStreamsRpcError = z.infer<typeof LoroStreamsRpcErrorSchema>;
export type LoroStreamsRpcResponse = z.infer<typeof LoroStreamsRpcResponseSchema>;
export type LoroSessionLiveStatusRpcResponse = z.infer<
  typeof LoroSessionLiveStatusRpcResponseSchema
>;
export type LocalProjectGitStateRpcResponse = z.infer<
  typeof LoroLocalProjectGitStateRpcResponseSchema
>;

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
const JSON_STREAM_CONTENT_TYPE = 'application/json';

export class LoroStreamsGatewayError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly detail?: string,
    readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = 'LoroStreamsGatewayError';
  }
}

export type { LoroJsonStreamState };

export type LoroJsonStreamBatch = {
  messages: unknown[];
  messageByteLengths?: readonly number[];
  nextOffset?: string;
  cursor?: string;
  upToDate: boolean;
};

export type LoroJsonLiveBatchHandler = (batch: LoroJsonStreamBatch) => Promise<void> | void;

export type LoroJsonLiveAutoCreateOptions = {
  readonly contentType?: string;
  readonly ttlSeconds?: number;
};

export type LoroJsonLiveReadOptions = {
  /** The response loop owns retries across SDK subscriptions and transport changes. */
  retryOwner?: 'response-dispatcher';
  signal?: AbortSignal;
  /**
   * SSE-first transport policy for this live stream. When provided it picks the
   * mode for each read and is told the outcome, so a broken SSE connection
   * falls back to long-poll instead of ending the read loop with an error. See
   * `live-mode-policy.ts`.
   */
  modePolicy?: LoroStreamsLiveModePolicy;
  autoCreate?: LoroJsonLiveAutoCreateOptions;
};

export type LoroStreamsJsonStreamClient = {
  readonly webSocketEnabled?: boolean;
  ensureJsonStream: (streamId: string, retentionSeconds?: number) => Promise<void>;
  appendJson: (streamId: string, value: unknown) => Promise<string | undefined>;
  appendRawJson?: (streamId: string, serializedBody: string) => Promise<string | undefined>;
  readJsonLive: (
    streamId: string,
    state: LoroJsonStreamState,
    onBatch: LoroJsonLiveBatchHandler,
    options?: LoroJsonLiveReadOptions
  ) => Promise<void>;
};

type JsonStreamOperation = 'ensure' | 'append' | 'live';
type JsonStreamLiveMode = LoroStreamsLiveRequestMode;

type StreamErrorContext = {
  operation: string;
  method: string;
  url: string;
};

type JsonStreamClientBinding = {
  client: StreamsClient;
  context: StreamErrorContext;
};

const getStreamErrorField = (error: StreamError, field: string): unknown =>
  (error as Record<string, unknown>)[field];

const redactUrlForError = (url: string): string => {
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return url;
  }
};

const formatStreamErrorContext = (
  context: StreamErrorContext | undefined,
  error: StreamError
): string => {
  const parts: string[] = [];
  if (context) {
    parts.push(
      `operation=${context.operation}`,
      `method=${context.method}`,
      `url=${redactUrlForError(context.url)}`
    );
  }

  const code = getStreamErrorField(error, 'code');
  if (typeof code === 'string' && code.length > 0) {
    parts.push(`code=${code}`);
  }

  const phase = getStreamErrorField(error, 'phase');
  if (typeof phase === 'string' && phase.length > 0) {
    parts.push(`phase=${phase}`);
  }

  const timeoutMs = getStreamErrorField(error, 'timeoutMs');
  if (typeof timeoutMs === 'number') {
    parts.push(`timeoutMs=${timeoutMs}`);
  }

  const status = getStreamErrorField(error, 'status');
  if (typeof status === 'number') {
    parts.push(`status=${status}`);
  }

  return parts.length > 0 ? ` (${parts.join(', ')})` : '';
};

function streamRetryAfterMs(error: StreamError): number | undefined {
  if (error.code === 'rate_limited') return error.retryAfterMs;
  if (error.code !== 'unknown') return undefined;
  const headers = error.headers;
  const ms = headers?.['stream-retry-after-ms'];
  if (ms && /^\d+$/.test(ms)) return Number(ms);
  const after = headers?.['retry-after'];
  if (!after) return undefined;
  if (/^\d+$/.test(after)) return Number(after) * 1000;
  const until = Date.parse(after);
  return Number.isFinite(until) ? until - Date.now() : undefined;
}

const toLoroGatewayError = (
  action: string,
  streamId: string,
  error: StreamError,
  context?: StreamErrorContext
): LoroStreamsGatewayError | Error => {
  const contextSuffix = formatStreamErrorContext(context, error);
  if ('status' in error && typeof error.status === 'number') {
    const detail = 'detail' in error && typeof error.detail === 'string' ? error.detail : undefined;
    return new LoroStreamsGatewayError(
      `Failed to ${action} ${streamId}${contextSuffix}: ${error.message}`,
      error.status,
      detail,
      streamRetryAfterMs(error)
    );
  }

  return new Error(`Failed to ${action} ${streamId}${contextSuffix}: ${error.message}`);
};

/**
 * Pure reads whose request append is repeated after a gateway 502/503/504. Any
 * other method may already have been delivered when a 502/504 is returned, and
 * the plaintext server does not deduplicate it, so it fails at once instead.
 */
const TRANSIENT_APPEND_RETRY_METHODS: ReadonlySet<string> = new Set([
  'machine/status',
  'machine/ping',
  'machine/preview-control',
  'session/preview-status',
]);

const unwrapStreamResult = <T>(
  action: string,
  streamId: string,
  result:
    | { readonly ok: true; readonly result: T }
    | { readonly ok: false; readonly result: StreamError },
  context?: StreamErrorContext
): T => {
  if (result.ok) {
    return result.result;
  }

  throw toLoroGatewayError(action, streamId, result.result, context);
};

const parseJsonPayload = (payload: StreamPart, streamId: string, context: string): unknown => {
  try {
    return payload.json();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON payload for ${streamId} during ${context}: ${message}`, {
      cause: error,
    });
  }
};

const parseJsonLivePayloadWithSizes = (
  payload: StreamPart,
  streamId: string,
  context: string
): { messages: unknown[]; messageByteLengths?: readonly number[] } => {
  const rawByteLengths =
    payload.body instanceof Uint8Array ? splitTopLevelJsonItemByteLengths(payload.body) : null;
  const parsed = parseJsonPayload(payload, streamId, context);
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  if (rawByteLengths && rawByteLengths.length === messages.length) {
    return { messages, messageByteLengths: rawByteLengths };
  }
  return { messages };
};

const normalizeRetentionSeconds = (retentionSeconds?: number): number | undefined => {
  if (typeof retentionSeconds !== 'number' || retentionSeconds <= 0) {
    return undefined;
  }

  return Math.trunc(retentionSeconds);
};

const isCompatibleExistingJsonStream = (
  stream: HeadStreamOutput,
  requestedTtlSeconds?: number
): boolean => {
  if (stream.contentType !== JSON_STREAM_CONTENT_TYPE || stream.closed) {
    return false;
  }

  if (requestedTtlSeconds === undefined) {
    return stream.ttlSeconds === undefined && stream.expiresAt === undefined;
  }

  if (stream.ttlSeconds === requestedTtlSeconds) {
    return true;
  }

  // Older machine RPC streams were created without retention metadata.
  return stream.ttlSeconds === undefined && stream.expiresAt === undefined;
};

export function createLoroStreamsJsonStreamClient(options: {
  host?: StreamsHost;
  bucketId: string;
  getToken: () => Promise<string>;
  auth?: (context?: StreamsAuthContext) => Promise<string | undefined>;
  getBaseUrl?: () => string | undefined;
  baseUrl?: string;
  fetchImpl?: FetchLike;
  liveMode?: JsonStreamLiveMode;
  /** Abort after this many ms without a live event. Defaults to 120s, 0 disables. */
  liveIdleTimeoutMs?: number;
  webSocket?:
    | StreamsClientWebSocketOptions
    | (Omit<StreamsClientWebSocketOptions, 'auth' | 'url'> & {
        readonly url?: string;
        readonly auth?: LoroStreamsWebSocketOptions['auth'];
      });
  timeout?: Partial<TimeoutConfig>;
  shardUrls?: {
    readonly bootstrap?: readonly string[];
    readonly catchup?: readonly string[];
    readonly largePost?: readonly string[];
    readonly other?: readonly string[];
  };
}): LoroStreamsJsonStreamClient {
  const rawFetch = options.fetchImpl ?? fetch;
  const fetchResponse: FetchLike = async (input, init) => {
    const response = await rawFetch(input, init);
    // A non-final page with no movement would spin *inside* SDK pagination
    // even with maxAttempts=0. Never deliver it as a new response page.
    if (init?.method === 'GET' && response.status === 200) {
      const query = new URL(input).searchParams;
      const offset = query.get('offset');
      if (
        offset !== null &&
        !query.has('live') &&
        response.headers.get('Stream-Next-Offset') === offset &&
        response.headers.get('Stream-Up-To-Date') !== 'true' &&
        response.headers.get('Stream-Closed') !== 'true'
      ) {
        void response.body?.cancel().catch(() => {});
        throw new Error('RPC catch-up page did not advance');
      }
    }
    return response;
  };
  const wsEnabled = options.webSocket?.enabled === true;
  const STREAM_CLIENT_CACHE_LIMIT = 128;
  const ENSURED_STREAM_CACHE_LIMIT = 256;
  const ENSURED_STREAM_MAX_TTL_MS = 5 * 60_000;
  const streamClientCache = new Map<string, StreamsClient>();
  const ensuredStreams = new Map<
    string,
    { readonly streamId: string; readonly expiresAt: number }
  >();
  const inFlightEnsures = new Map<string, Promise<void>>();
  const lastTailProbeByStream = new Map<string, number>();

  const evictEnsuredStream = (streamId: string): void => {
    lastTailProbeByStream.delete(streamId);
    for (const [key, entry] of ensuredStreams) {
      if (entry.streamId === streamId) {
        ensuredStreams.delete(key);
      }
    }
  };

  const getStreamUrl = (streamId: string, operation: JsonStreamOperation = 'ensure'): string => {
    const baseUrl = normalizeLoroGatewayBaseUrl(options.getBaseUrl?.() ?? options.baseUrl);
    const operationBaseUrl = selectJsonStreamOperationBaseUrl(
      baseUrl,
      streamId,
      operation,
      options.shardUrls
    );
    return new URL(
      `${operationBaseUrl}/ds/${encodeURIComponent(options.bucketId)}/${encodeURIComponent(streamId)}`
    ).toString();
  };

  const getStreamClient = (
    streamId: string,
    operation: JsonStreamOperation = 'ensure',
    retryOwner?: LoroJsonLiveReadOptions['retryOwner']
  ): JsonStreamClientBinding & { webSocket?: StreamsClientWebSocketOptions } => {
    const baseUrl = normalizeLoroGatewayBaseUrl(options.getBaseUrl?.() ?? options.baseUrl);
    const url = getStreamUrl(streamId, operation);
    const method = operation === 'append' ? 'POST' : 'GET';
    const resolvedWebSocket = wsEnabled
      ? ({
          ...options.webSocket,
          url: options.webSocket?.url ?? baseUrl,
        } as StreamsClientWebSocketOptions)
      : undefined;
    const cacheKey = `${retryOwner ?? 'sdk'}\0${operation}\0${url}\0${resolvedWebSocket?.url ?? ''}`;
    let client = streamClientCache.get(cacheKey);
    if (client) {
      streamClientCache.delete(cacheKey);
      streamClientCache.set(cacheKey, client);
    } else {
      const connectTimeoutMs =
        options.timeout?.connectTimeoutMs ?? DEFAULT_LORO_STREAMS_RPC_CONNECT_TIMEOUT_MS;
      const baseTimeout: Partial<TimeoutConfig> = {
        ...options.timeout,
        connectTimeoutMs,
      };
      const fetchImpl = retryOwner === 'response-dispatcher' ? fetchResponse : rawFetch;
      client = new StreamsClient({
        url,
        ...(retryOwner === 'response-dispatcher' ? { retry: { maxAttempts: 0 } } : {}),
        auth: options.auth
          ? async (context) => {
              const token = await options.auth!(context);
              if (!token?.trim()) throw new Error('Loro Streams token unavailable');
              return token;
            }
          : async () => await options.getToken(),
        fetch: (options.host
          ? createStreamsAttribution(options.host, {
              target: baseUrl,
              shardUrls: options.shardUrls,
              fetch: fetchImpl,
              action: 'machine_rpc',
            }).fetch
          : fetchImpl) as typeof fetch,
        ...(resolvedWebSocket ? { webSocket: resolvedWebSocket } : {}),
        // RPC appends retain their request deadline; SDK bulk uploads default to 60s.
        timeout:
          operation === 'append'
            ? {
                ...baseTimeout,
                uploadTimeoutMs: options.timeout?.uploadTimeoutMs ?? connectTimeoutMs,
              }
            : baseTimeout,
      });
      if (streamClientCache.size >= STREAM_CLIENT_CACHE_LIMIT) {
        const oldestKey = streamClientCache.keys().next().value;
        if (oldestKey !== undefined) streamClientCache.delete(oldestKey);
      }
      streamClientCache.set(cacheKey, client);
    }
    return {
      client,
      context: {
        operation: `json.${operation}`,
        method: operation === 'ensure' ? 'PUT' : method,
        url,
      },
      webSocket: resolvedWebSocket,
    };
  };

  return {
    webSocketEnabled: wsEnabled,
    ensureJsonStream: async (streamId: string, retentionSeconds?: number): Promise<void> => {
      const { client: streamClient, context } = getStreamClient(streamId);
      const requestedTtlSeconds = normalizeRetentionSeconds(retentionSeconds);
      const ensureKey = `${context.url}\0${requestedTtlSeconds ?? 'none'}`;
      const now = Date.now();
      const cached = ensuredStreams.get(ensureKey);
      if (cached && cached.expiresAt > now) {
        return;
      }
      const existingInFlight = inFlightEnsures.get(ensureKey);
      if (existingInFlight) {
        return await existingInFlight;
      }

      const promise = (async () => {
        const createResult = await streamClient.create({
          contentType: JSON_STREAM_CONTENT_TYPE,
          ttlSeconds: requestedTtlSeconds,
        });

        if (!createResult.ok) {
          let compatibleExisting = false;
          if ('status' in createResult.result && createResult.result.status === 409) {
            const headResult = await streamClient.head();
            if (
              headResult.ok &&
              isCompatibleExistingJsonStream(headResult.result, requestedTtlSeconds)
            ) {
              compatibleExisting = true;
            } else if (!headResult.ok) {
              throw toLoroGatewayError('inspect existing stream', streamId, headResult.result, {
                ...context,
                operation: 'json.ensure.head',
                method: 'HEAD',
              });
            }
          }
          if (!compatibleExisting) {
            throw toLoroGatewayError('ensure stream', streamId, createResult.result, context);
          }
        }

        const cacheTtlMs =
          requestedTtlSeconds !== undefined
            ? Math.min(
                ENSURED_STREAM_MAX_TTL_MS,
                Math.max(1_000, Math.floor((requestedTtlSeconds * 1000) / 2))
              )
            : ENSURED_STREAM_MAX_TTL_MS;
        if (ensuredStreams.size >= ENSURED_STREAM_CACHE_LIMIT && !ensuredStreams.has(ensureKey)) {
          const oldestKey = ensuredStreams.keys().next().value;
          if (oldestKey !== undefined) ensuredStreams.delete(oldestKey);
        }
        ensuredStreams.set(ensureKey, {
          streamId,
          expiresAt: Date.now() + cacheTtlMs,
        });
      })().finally(() => {
        if (inFlightEnsures.get(ensureKey) === promise) {
          inFlightEnsures.delete(ensureKey);
        }
      });

      inFlightEnsures.set(ensureKey, promise);
      return await promise;
    },

    appendJson: async (streamId: string, value: unknown): Promise<string | undefined> => {
      const { client: streamClient, context } = getStreamClient(streamId, 'append');
      const appendResult = await streamClient.append({
        part: {
          contentType: JSON_STREAM_CONTENT_TYPE,
          body: JSON.stringify(value),
        },
      });
      if (
        !appendResult.ok &&
        'status' in appendResult.result &&
        (appendResult.result.status === 404 || appendResult.result.status === 410)
      ) {
        evictEnsuredStream(streamId);
      }
      const result = unwrapStreamResult('append to stream', streamId, appendResult, context);

      return result.nextOffset;
    },

    appendRawJson: async (
      streamId: string,
      serializedBody: string
    ): Promise<string | undefined> => {
      const { client: streamClient, context } = getStreamClient(streamId, 'append');
      const appendResult = await streamClient.append({
        part: {
          contentType: JSON_STREAM_CONTENT_TYPE,
          body: serializedBody,
        },
      });
      if (
        !appendResult.ok &&
        'status' in appendResult.result &&
        (appendResult.result.status === 404 || appendResult.result.status === 410)
      ) {
        evictEnsuredStream(streamId);
      }
      const result = unwrapStreamResult('append to stream', streamId, appendResult, context);

      return result.nextOffset;
    },

    readJsonLive: async (
      streamId: string,
      state: LoroJsonStreamState,
      onBatch: LoroJsonLiveBatchHandler,
      liveOptions?: LoroJsonLiveReadOptions
    ): Promise<void> => {
      const {
        client: streamClient,
        context,
        webSocket,
      } = getStreamClient(streamId, 'live', liveOptions?.retryOwner);

      const modePolicy = liveOptions?.modePolicy;
      const requestedMode = modePolicy?.selectRequestMode() ?? options.liveMode ?? 'sse';
      const liveMode: JsonStreamLiveMode = wsEnabled
        ? requestedMode === 'long-poll'
          ? 'long-poll'
          : 'auto'
        : requestedMode;
      let observedTransport: LoroStreamsLiveTransport | undefined;
      let deliveredBatch = false;
      let readError: unknown;
      let observedOffset = state.nextOffset;
      let sawDataSinceLastUpToDate = false;
      const allowAutoCreate =
        liveOptions?.autoCreate !== undefined && isInitialJsonStreamOffset(state.nextOffset);

      const watchdog = createLiveIdleWatchdog(
        options.liveIdleTimeoutMs ?? DEFAULT_LIVE_IDLE_TIMEOUT_MS,
        liveOptions?.signal,
        { startDisarmed: wsEnabled && liveMode !== 'long-poll' }
      );
      try {
        for await (const event of streamClient.live({
          offset: state.nextOffset ?? 'now',
          mode: liveMode,
          ...(webSocket ? { webSocket } : {}),
          ...(allowAutoCreate ? { autoCreate: liveOptions.autoCreate } : {}),
          signal: watchdog.signal,
        })) {
          if (event.mode === 'ws') {
            watchdog.disarm();
          } else {
            watchdog.reset();
          }
          observedTransport = event.mode;
          modePolicy?.noteObservedTransport?.(event.mode);
          switch (event.type) {
            case 'data':
            case 'up_to_date':
            case 'eof': {
              let effectiveNextOffset = event.nextOffset;
              if (event.type === 'data') {
                sawDataSinceLastUpToDate = true;
                observedOffset = event.nextOffset;
                lastTailProbeByStream.delete(streamId);
              } else if (event.type === 'up_to_date') {
                const priorOffset = observedOffset;
                const offsetComparison =
                  priorOffset !== undefined
                    ? compareJsonStreamOffsets(event.nextOffset, priorOffset)
                    : undefined;
                const isEmptyPositiveUpToDate =
                  !sawDataSinceLastUpToDate &&
                  isPositiveJsonStreamOffset(priorOffset) &&
                  offsetComparison !== undefined &&
                  offsetComparison <= 0;
                sawDataSinceLastUpToDate = false;
                if (isEmptyPositiveUpToDate) {
                  const minIntervalMs =
                    event.mode === 'long-poll'
                      ? LONG_POLL_RECREATED_STREAM_HEAD_PROBE_MIN_INTERVAL_MS
                      : LIVE_RECREATED_STREAM_HEAD_PROBE_MIN_INTERVAL_MS;
                  const nowMs = Date.now();
                  const lastTailProbeAtMs = lastTailProbeByStream.get(streamId) ?? -Infinity;
                  if (nowMs - lastTailProbeAtMs >= minIntervalMs) {
                    if (
                      lastTailProbeByStream.size >= ENSURED_STREAM_CACHE_LIMIT &&
                      !lastTailProbeByStream.has(streamId)
                    ) {
                      const oldestStreamId = lastTailProbeByStream.keys().next().value;
                      if (oldestStreamId !== undefined) {
                        lastTailProbeByStream.delete(oldestStreamId);
                      }
                    }
                    lastTailProbeByStream.delete(streamId);
                    lastTailProbeByStream.set(streamId, nowMs);
                    let headResult: Awaited<ReturnType<StreamsClient['head']>> | undefined;
                    try {
                      headResult = await streamClient.head({ signal: watchdog.signal });
                    } catch (probeError) {
                      if (watchdog.signal.aborted) throw probeError;
                      headResult = undefined;
                    }
                    if (headResult && typeof headResult === 'object' && 'ok' in headResult) {
                      if (!headResult.ok) {
                        if (
                          'status' in headResult.result &&
                          (headResult.result.status === 404 || headResult.result.status === 410)
                        ) {
                          evictEnsuredStream(streamId);
                          throw toLoroGatewayError(
                            'read live updates from',
                            streamId,
                            headResult.result,
                            {
                              ...context,
                              operation: 'json.live.head',
                              method: 'HEAD',
                            }
                          );
                        }
                      } else if (
                        isStreamTailBehindOffset(headResult.result.nextOffset, priorOffset!)
                      ) {
                        evictEnsuredStream(streamId);
                        throw new LoroStreamsGatewayError(
                          `Failed to read live updates from stream "${streamId}": stream tail offset ${headResult.result.nextOffset} is behind saved offset ${priorOffset} (status=410, code=offset_gone, operation=json.live.head, method=HEAD, url=${redactUrlForError(context.url)})`,
                          410
                        );
                      }
                    }
                  }
                }
                effectiveNextOffset =
                  offsetComparison !== undefined &&
                  offsetComparison < 0 &&
                  priorOffset !== undefined
                    ? priorOffset
                    : event.nextOffset;
                observedOffset = effectiveNextOffset;
              }
              const cursor = event.type === 'eof' ? undefined : event.cursor;
              // Other readers retain their existing intake semantics. A request
              // reader in particular must not replay partially dispatched writes.
              const commit = () => {
                deliveredBatch = true;
                state.nextOffset = effectiveNextOffset;
                state.cursor = cursor;
              };
              if (!liveOptions?.retryOwner) commit();
              await onBatch({
                ...(event.type === 'data'
                  ? parseJsonLivePayloadWithSizes(event.payload, streamId, 'live read')
                  : { messages: [] }),
                nextOffset: effectiveNextOffset,
                cursor,
                upToDate: event.type !== 'data',
              });
              if (liveOptions?.retryOwner) commit();
              if (event.type === 'eof') return;
              break;
            }
            case 'reconnecting':
            case 'reconnected':
              sawDataSinceLastUpToDate = false;
              break;
            case 'error':
              if (
                'status' in event.error &&
                (event.error.status === 404 || event.error.status === 410)
              ) {
                evictEnsuredStream(streamId);
              }
              throw toLoroGatewayError('read live updates from', streamId, event.error, context);
          }
        }
      } catch (error) {
        readError = error;
        throw error;
      } finally {
        watchdog.dispose();
        // A read the caller cut short (stop, or a policy-driven transport
        // switch) says nothing about transport health, so it is not scored.
        if (modePolicy && liveOptions?.signal?.aborted !== true) {
          modePolicy.noteReadOutcome({
            requestedMode: liveMode,
            observedTransport,
            deliveredBatch,
            error: readError,
          });
        }
      }
    },
  };
}

type LiveIdleWatchdog = {
  /** Signal to pass to the underlying live read; aborts on stop or idle timeout. */
  readonly signal: AbortSignal;
  /** Call on every received event to restart the idle timer. */
  reset(): void;
  /** Clear the timer when a ping/pong-backed WebSocket connection takes over. */
  disarm(): void;
  /** Clear the timer and detach the parent-signal listener. */
  dispose(): void;
};

/**
 * Idle watchdog for a single `readJsonLive` iteration. Aborts the live read (with
 * a plain AbortError, so the streams client returns a clean "done") when no event
 * arrives within `timeoutMs`, or immediately when `parentSignal` aborts. Pass a
 * non-positive `timeoutMs` to disable the idle timer while still linking the stop
 * signal.
 */
function createLiveIdleWatchdog(
  timeoutMs: number,
  parentSignal: AbortSignal | undefined,
  options?: { readonly startDisarmed?: boolean }
): LiveIdleWatchdog {
  const controller = new AbortController();
  const armed = Number.isFinite(timeoutMs) && timeoutMs > 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onParentAbort = (): void => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  const disarm = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const reset = (): void => {
    if (!armed || controller.signal.aborted) {
      return;
    }
    disarm();
    // Unref where available so the timer never keeps a Node process alive.
    timer = setTimeout(() => controller.abort(), timeoutMs);
    (timer as { unref?: () => void }).unref?.();
  };

  const dispose = (): void => {
    disarm();
    parentSignal?.removeEventListener('abort', onParentAbort);
  };

  if (!options?.startDisarmed) {
    reset();
  }
  return { signal: controller.signal, reset, disarm, dispose };
}

function selectJsonStreamOperationBaseUrl(
  baseUrl: string,
  streamId: string,
  operation: 'ensure' | 'append' | 'live',
  shardUrls?: {
    readonly bootstrap?: readonly string[];
    readonly catchup?: readonly string[];
    readonly largePost?: readonly string[];
    readonly other?: readonly string[];
  }
): string {
  const shardCandidates =
    operation === 'append'
      ? (shardUrls?.largePost ?? shardUrls?.other)
      : operation === 'live'
        ? (shardUrls?.catchup ?? shardUrls?.bootstrap ?? shardUrls?.other)
        : shardUrls?.other;
  // Stable per-stream shard selection (not random) so a given request/response
  // stream always targets the same host. A fixed URL lets the browser reuse the
  // warm connection and, crucially, keep the cross-origin CORS preflight cached
  // instead of re-preflighting a freshly-picked write shard on every append.
  const shardBaseUrl = selectStableShardUrl(shardCandidates, streamId);
  if (!shardBaseUrl) return baseUrl;

  try {
    const selected = new URL(shardBaseUrl);
    const next = new URL(baseUrl);
    next.protocol = selected.protocol;
    next.host = selected.host;
    return next.toString().replace(/\/$/, '');
  } catch {
    return baseUrl;
  }
}

function selectStableShardUrl(
  candidates: readonly string[] | undefined,
  streamId: string
): string | undefined {
  if (!candidates || candidates.length === 0) return undefined;
  let hash = 2166136261;
  for (let index = 0; index < streamId.length; index += 1) {
    hash ^= streamId.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return candidates[(hash >>> 0) % candidates.length];
}

export type LoggerLike = {
  debug?: (message: string) => void;
  warn?: (message: string) => void;
  error?: (message: string) => void;
};

export type LoroStreamsMachineRpcTrace = (event: string, details: Record<string, unknown>) => void;

const CODE_COLLAB_V2_RPC_PAYLOAD_AAD_LABEL = 'lody-code-collab-v2-machine-rpc-payload-v1';

const getSubtleCryptoOrThrow = (): SubtleCrypto => {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('WebCrypto is required for remote Code Collab RPC payload envelopes.');
  }
  return subtle;
};

const getCryptoOrThrow = (): Crypto => {
  if (!globalThis.crypto?.getRandomValues) {
    throw new Error(
      'WebCrypto random source is required for remote Code Collab RPC payload envelopes.'
    );
  }
  return globalThis.crypto;
};

const importCodeCollabV2ContentKey = async (ownerSessionId: string): Promise<CryptoKey> => {
  return await getSubtleCryptoOrThrow().importKey(
    'raw',
    copyToArrayBuffer(deriveCodeCollabV2ContentKeyBytes(ownerSessionId)),
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt']
  );
};

const codeCollabV2PayloadAdditionalData = (
  ownerSessionId: string,
  keyId: string,
  keyVersion: number
): Uint8Array =>
  new TextEncoder().encode(
    `${CODE_COLLAB_V2_RPC_PAYLOAD_AAD_LABEL}\0${ownerSessionId}\0${keyId}\0${keyVersion}`
  );

export const encryptCodeCollabV2RpcPayload = async (
  ownerSessionId: string,
  payload: unknown
): Promise<CodeCollabV2RpcContentEnvelope> => {
  const normalizedOwnerSessionId = ownerSessionId.trim();
  if (!normalizedOwnerSessionId) {
    throw new Error('Code Collab owner session id is required for RPC payload encryption.');
  }

  const keyId = deriveCodeCollabV2ContentKeyId(normalizedOwnerSessionId);
  const iv = new Uint8Array(12);
  getCryptoOrThrow().getRandomValues(iv);
  const plaintext = sharedRpcTextEncoder.encode(JSON.stringify(payload));
  const ciphertext = new Uint8Array(
    await getSubtleCryptoOrThrow().encrypt(
      {
        name: 'AES-GCM',
        iv: copyToArrayBuffer(iv),
        additionalData: copyToArrayBuffer(
          codeCollabV2PayloadAdditionalData(normalizedOwnerSessionId, keyId, 1)
        ),
      },
      await importCodeCollabV2ContentKey(normalizedOwnerSessionId),
      copyToArrayBuffer(plaintext)
    )
  );

  return {
    type: 'code-collab-v2-content-envelope',
    keyVersion: 1,
    algorithm: 'AES-256-GCM',
    ownerSessionId: normalizedOwnerSessionId,
    keyId,
    iv: bytesToBase64Url(iv),
    ciphertext: bytesToBase64Url(ciphertext),
  };
};

export const decryptCodeCollabV2RpcPayload = async (
  envelope: CodeCollabV2RpcContentEnvelope,
  expectedOwnerSessionId?: string
): Promise<unknown> => {
  const parsed = CodeCollabV2RpcContentEnvelopeSchema.parse(envelope);
  const normalizedOwnerSessionId = parsed.ownerSessionId.trim();
  if (expectedOwnerSessionId && normalizedOwnerSessionId !== expectedOwnerSessionId.trim()) {
    throw new Error('Code Collab RPC payload owner session mismatch.');
  }
  if (parsed.keyId !== deriveCodeCollabV2ContentKeyId(normalizedOwnerSessionId)) {
    throw new Error('Code Collab RPC payload key id mismatch.');
  }

  const iv = base64UrlToBytes(parsed.iv);
  const ciphertext = base64UrlToBytes(parsed.ciphertext);
  const plaintext = await getSubtleCryptoOrThrow().decrypt(
    {
      name: 'AES-GCM',
      iv: copyToArrayBuffer(iv),
      additionalData: copyToArrayBuffer(
        codeCollabV2PayloadAdditionalData(normalizedOwnerSessionId, parsed.keyId, parsed.keyVersion)
      ),
    },
    await importCodeCollabV2ContentKey(normalizedOwnerSessionId),
    copyToArrayBuffer(ciphertext)
  );
  return JSON.parse(sharedRpcTextDecoder.decode(plaintext));
};

const copyToArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
};

const sharedRpcTextEncoder = new TextEncoder();
const sharedRpcTextDecoder = new TextDecoder();

const utf8ByteLength = (text: string): number =>
  typeof Buffer !== 'undefined'
    ? Buffer.byteLength(text, 'utf8')
    : sharedRpcTextEncoder.encode(text).byteLength;

export const createEncryptedCodeCollabV2RpcResponseMeasurer = (args: {
  readonly id: string;
  readonly method: LoroStreamsRpcMethod;
  readonly rpcVersion: string;
  readonly machineId: string;
  readonly ownerSessionId: string;
}): ((value: unknown) => number) => {
  const normalizedOwnerSessionId = args.ownerSessionId.trim();
  const keyId = deriveCodeCollabV2ContentKeyId(normalizedOwnerSessionId);
  const fixedEnvelopeBytes = utf8ByteLength(
    JSON.stringify({
      jsonrpc: JSON_RPC_VERSION,
      id: args.id,
      method: args.method,
      rpcVersion: args.rpcVersion,
      machineId: args.machineId,
      result: {
        type: 'code-collab-v2-content-envelope',
        keyVersion: 1,
        algorithm: 'AES-256-GCM',
        ownerSessionId: normalizedOwnerSessionId,
        keyId,
        iv: '0'.repeat(16),
        ciphertext: '',
      },
    })
  );
  return (value: unknown): number => {
    const plaintextBytes = utf8ByteLength(JSON.stringify(value));
    const ciphertextBytes = plaintextBytes + 16; // AES-256-GCM 128-bit auth tag
    const base64UrlChars = Math.floor((ciphertextBytes * 4 + 2) / 3);
    return fixedEnvelopeBytes + base64UrlChars;
  };
};

const bytesToBase64Url = (bytes: Uint8Array): string => {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url');
  }
  let binary = '';
  for (let offset = 0; offset < bytes.byteLength; offset += 0x8000) {
    const chunk = bytes.subarray(offset, Math.min(bytes.byteLength, offset + 0x8000));
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
};

const base64UrlToBytes = (value: string): Uint8Array => {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(value, 'base64url');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
};

export type LoroMachineRpcResult =
  | CodeCollabOpenDiffManifestResponse
  | CodeCollabReadBlobResponse
  | CodeCollabV3QueryResponse
  | CodeCollabV3ReadResponse
  | CodeCollabV3DiffResponse
  | CodeCollabV3DiffReadResponse
  | CodeCollabV3SaveResponse
  | CodeCollabV3ErrorResponse
  | {
      readonly type?: never;
      readonly status:
        | 'ok'
        | 'unchanged'
        | 'conflict'
        | 'uploading'
        | 'aborted'
        | 'committing'
        | 'upload_expired'
        | 'content_matches'
        | 'unknown';
      readonly [key: string]: unknown;
    }
  | RemoteAutomationHandshake
  | RemoteAutomationRpcResult
  | RemoteAutomationEncryptedResponse
  | MachineStatusResponse
  | MachinePreviewControlResponse
  | MachinePingResponse
  | MachineRestartResponse
  | MachineUpgradeResponse
  | CodeCollabV2RpcResponse
  | CodeCollabV2Error
  | FilePreviewV3Response
  | FileDownloadResponse
  | SessionDirectoryListResponse
  | MachineProviderRateLimitsRefreshResponse
  | MachineAcpCapabilitiesRefreshResponse
  | MachineAcpAuthenticateResponse
  | MachineAcpAuthenticationProgressMessage
  | MachineAcpBinaryStatusResponse
  | MachineAcpBinaryInstallResponse
  | MachineAcpBinaryProgressMessage
  | MemoryProviderResponse
  | MachineMemoryRepoResponse
  | MachinePiExtensionsResponse
  | MachineBugReportResponse
  | SorbetRemoteControlResponse
  | MachineGitHostRemoteControlResponse
  | MachineBotTriggersRemoteControlResponse
  | MachineBotRequestsRemoteControlResponse
  | SealedControlRpcFailure
  | AgentConfigRpcResult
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
  | SessionQueueOperationResponse
  | SessionHistoryReadResponse
  | SessionHistorySubscriptionResponse
  | SessionHistoryWriteResponse
  | SessionPreviewCreateResponse
  | SessionPreviewRevokeResponse
  | SessionPreviewStatusResponse
  | IosSimulatorRemoteResponse
  | AndroidEmulatorRemoteResponse
  | ProjectProbeLocalMemberResult
  | LocalProjectGitStateRpcResponse
  | LocalProjectListBranchesRpcResponse
  | LocalProjectControlResponse;

const historyRpcFailureResponse = (
  method: 'session/history-read' | 'session/history-write',
  context: { sessionId: string; operation?: SessionHistoryWriteOperation } | undefined,
  error: LoroStreamsRpcError,
  failure?: SessionHistoryRpcFailure
): SessionHistoryRpcReadResponse | SessionHistoryRpcWriteResponse => {
  const common = {
    sessionId: (context?.sessionId ?? '') as SessionId,
    success: false,
    error: `${error.code}: ${error.message}`,
    ...(failure ? { rpcFailure: failure } : {}),
  };
  return method === 'session/history-read'
    ? { ...common, type: 'session/history-read_response' }
    : {
        ...common,
        type: 'session/history-write_response',
        operation: context?.operation ?? 'append',
      };
};

const toLegacyRpcErrorResponse = (
  method: LoroStreamsRpcMethod,
  machineId: string,
  error: LoroStreamsRpcError,
  refreshContext?: {
    configId: AgentConfigId;
    cliType: RpcAgentConfigCliType;
    agentType: string;
  },
  pingContext?: { requestId: string },
  lifecycleContext?: { requestId: string; targetVersion?: string },
  binaryContext?: { agentType: string; requestId?: string },
  cancelContext?: { sessionId: string },
  forkContext?: { sourceSessionId: string; targetSessionId: string },
  editAndResendContext?: { sessionId: string; replacementUserTurnId: string },
  steerContext?: { sessionId: string; userTurnId: string },
  goalContext?: { sessionId: string; action: SessionGoalAction },
  previewContext?: { sessionId: string },
  localProjectContext?: {
    workspaceId?: string;
    localProjectId?: string;
    type?: LocalProjectControlRequest['type'];
  },
  dispatchContext?: { sessionId: string; userTurnId: string },
  historyContext?: { sessionId: string; operation?: SessionHistoryWriteOperation },
  historyFailure?: SessionHistoryRpcFailure
): LoroMachineRpcResult => {
  if (isSealedControlRpcMethod(method))
    return {
      type: `${method}_response`,
      machineId,
      success: false,
      error: error.code,
      message: error.message,
    };
  if (method === 'machine/automation-control')
    return {
      type: 'machine/automation-control_response',
      machineId,
      success: false,
      error: `${error.code}: ${error.message}`,
    };
  if (method === 'session/automation-control')
    return {
      type: 'session/automation-control_response',
      sessionId: previewContext?.sessionId ?? '',
      success: false,
      error: `${error.code}: ${error.message}`,
    };
  if (method === 'machine/preview-control') {
    return {
      type: 'machine/preview-control_response',
      machineId: machineId as MachinePreviewControlResponse['machineId'],
      success: false,
      error: `${error.code}: ${error.message}`,
    };
  }

  if (method === 'machine/status') {
    return {
      type: 'machine/status_response',
      machineId: machineId as MachineStatusResponse['machineId'],
      success: false,
      error: `${error.code}: ${error.message}`,
    };
  }

  if (method === 'machine/ping') {
    return {
      type: 'machine/ping_response',
      machineId: machineId as MachinePingResponse['machineId'],
      requestId: pingContext?.requestId ?? '',
      success: false,
      error: `${error.code}: ${error.message}`,
    };
  }

  if (method === 'machine/restart') {
    return {
      type: 'machine/restart_response',
      machineId: machineId as MachineRestartResponse['machineId'],
      requestId: lifecycleContext?.requestId ?? '',
      success: false,
      accepted: false,
      disposition: 'error',
      error: `${error.code}: ${error.message}`,
    };
  }

  if (method === 'machine/upgrade') {
    return {
      type: 'machine/upgrade_response',
      machineId: machineId as MachineUpgradeResponse['machineId'],
      requestId: lifecycleContext?.requestId ?? '',
      success: false,
      accepted: false,
      disposition: 'error',
      targetVersion: lifecycleContext?.targetVersion,
      error: `${error.code}: ${error.message}`,
    };
  }

  if (method === 'machine/acp-capabilities-refresh') {
    return {
      type: 'machine/acp-capabilities-refresh_response',
      machineId: machineId as MachineAcpCapabilitiesRefreshResponse['machineId'],
      configId: refreshContext?.configId ?? ('' as AgentConfigId),
      cliType: refreshContext?.cliType ?? 'builtin',
      agentType: refreshContext?.agentType ?? 'unknown',
      success: false,
      error: `${error.code}: ${error.message}`,
    };
  }

  if (method === 'machine/acp-authenticate') {
    return {
      type: 'machine/acp-authenticate_response',
      machineId: machineId as MachineAcpAuthenticateResponse['machineId'],
      requestId: binaryContext?.requestId ?? '',
      agentType: binaryContext?.agentType ?? 'unknown',
      success: false,
      disposition: 'error',
      error: `${error.code}: ${error.message}`,
    };
  }

  if (method === 'machine/acp-binary-status') {
    return {
      type: 'machine/acp-binary-status_response',
      machineId: machineId as MachineAcpBinaryStatusResponse['machineId'],
      agentType: binaryContext?.agentType ?? 'unknown',
      success: false,
      status: 'not-installed',
      error: `${error.code}: ${error.message}`,
    };
  }

  if (method === 'machine/acp-binary-install') {
    return {
      type: 'machine/acp-binary-install_response',
      machineId: machineId as MachineAcpBinaryInstallResponse['machineId'],
      agentType: binaryContext?.agentType ?? 'unknown',
      success: false,
      error: `${error.code}: ${error.message}`,
    };
  }

  if (method === 'machine/memory')
    return { type: 'machine/memory', status: 'error', memories: [], error: error.message };

  if (method === 'machine/memory-repo') {
    return {
      type: 'machine/memory-repo',
      ok: false,
      errorCode: 'unavailable',
      error: error.message,
    };
  }

  if (method === 'machine/pi-extensions') {
    return { success: false, error: error.message };
  }

  if (method === 'machine/bug-report') {
    return {
      type: 'machine/bug-report_response',
      machineId: machineId as MachineBugReportResponse['machineId'],
      success: false,
      error: `${error.code}: ${error.message}`,
    };
  }

  if (method === 'session/cancel' || method === 'session/terminate') {
    return {
      type: method === 'session/cancel' ? 'session/cancel_response' : 'session/terminate_response',
      sessionId: (cancelContext?.sessionId ?? '') as SessionCancelResponse['sessionId'],
      success: false,
      error: `${error.code}: ${error.message}`,
    };
  }

  if (method === 'session/withdraw-input') {
    return {
      type: 'session/withdraw-input_response',
      sessionId: cancelContext?.sessionId ?? 'unknown',
      userTurnId: 'unknown',
      outcome: 'error',
      error: `${error.code}: ${error.message}`,
    } satisfies SessionWithdrawInputResponse;
  }

  if (method === 'session/live-status') {
    return {
      type: 'session/live-status_response',
      machineId,
      sessionId: cancelContext?.sessionId ?? '',
      success: false,
      state: 'unknown',
      error: `${error.code}: ${error.message}`,
    };
  }

  if (method === 'session/fork') {
    return sessionForkFailure(
      {
        sourceSessionId: (forkContext?.sourceSessionId ??
          '') as SessionForkResponse['sourceSessionId'],
        targetSessionId: (forkContext?.targetSessionId ??
          '') as SessionForkResponse['targetSessionId'],
      },
      'INTERNAL_ERROR',
      `${error.code}: ${error.message}`
    );
  }

  if (method === 'session/generate-title') {
    return sessionGenerateTitleFailure(
      (cancelContext?.sessionId ?? '') as SessionGenerateTitleResponse['sessionId'],
      error.code === LORO_STREAMS_RPC_ERROR_CODES.methodUnavailable
        ? 'UNSUPPORTED'
        : 'INTERNAL_ERROR',
      `${error.code}: ${error.message}`
    );
  }

  if (method === 'session/edit-and-resend') {
    return sessionEditAndResendFailure(
      {
        sessionId: (editAndResendContext?.sessionId ??
          '') as SessionEditAndResendResponse['sessionId'],
        replacementUserTurnId: editAndResendContext?.replacementUserTurnId ?? '',
      },
      'INTERNAL_ERROR',
      `${error.code}: ${error.message}`
    );
  }

  if (method === 'session/goal') {
    return {
      type: 'session/goal_response',
      sessionId: (goalContext?.sessionId ?? '') as SessionGoalResponse['sessionId'],
      action: goalContext?.action ?? 'pause',
      accepted: false,
      disposition: 'error',
      error: `${error.code}: ${error.message}`,
    };
  }

  if (method === 'session/steer') {
    return {
      type: 'session/steer_response',
      sessionId: (steerContext?.sessionId ?? '') as SessionSteerResponse['sessionId'],
      userTurnId: steerContext?.userTurnId ?? '',
      applied: false,
      disposition: 'error',
      error: `${error.code}: ${error.message}`,
    };
  }

  if (method === 'session/dispatch-turn') {
    return {
      type: 'session/dispatch-turn_response',
      sessionId: (dispatchContext?.sessionId ?? '') as SessionDispatchTurnResponse['sessionId'],
      userTurnId: dispatchContext?.userTurnId ?? '',
      accepted: false,
      disposition: 'error',
      error: `${error.code}: ${error.message}`,
    };
  }

  if (method === 'session/history-read' || method === 'session/history-write') {
    return historyRpcFailureResponse(method, historyContext, error, historyFailure);
  }

  if (method === 'file/download-chunk') {
    const parsed = FileDownloadResponseSchema.safeParse({ status: 'error', code: error.code });
    return parsed.success ? parsed.data : { status: 'error', code: 'transient_io' };
  }

  if (method === 'file/preview' || method === 'file/list-dir') {
    const parsedData = FilePreviewV3ErrorSchema.safeParse(error.data);
    if (parsedData.success) {
      return {
        ...parsedData.data,
        message: parsedData.data.message ?? error.message,
      };
    }
    const parsedCode = FilePreviewV3ErrorCodeSchema.safeParse(error.code);
    return {
      status: 'error',
      v: FILE_PREVIEW_PROTOCOL_VERSION,
      code: parsedCode.success ? parsedCode.data : 'transient_io',
      message: error.message,
      retryable: error.code === 'request_failed' || error.code === 'machine_rpc_unavailable',
    };
  }

  if (isCodeCollabV3RemoteMethod(method)) {
    const parsedData = CodeCollabV3ErrorResponseSchema.safeParse(error.data);
    if (parsedData.success) {
      return parsedData.data;
    }
    const parsedCode = CodeCollabV3ErrorCodeSchema.safeParse(error.code);
    if (parsedCode.success) {
      return {
        status: 'error',
        code: parsedCode.data,
        ...(parsedCode.data === 'busy' ? { retryable: true } : {}),
      };
    }
    if (error.code === 'forbidden' || error.code === 'unauthorized') {
      return { status: 'error', code: 'permission_denied' };
    }
    const retryable = error.code === 'request_failed' || error.code === 'machine_rpc_unavailable';
    return {
      status: 'error',
      code: 'unavailable',
      ...(retryable ? { retryable: true } : {}),
    };
  }

  if (method.startsWith('code-collab/')) {
    const parsedData = CodeCollabV2ErrorSchema.safeParse(error.data);
    if (parsedData.success) {
      return {
        ...parsedData.data,
        message: parsedData.data.message ?? error.message,
      };
    }
    const parsed = CodeCollabV2ErrorCodeSchema.safeParse(error.code);
    return {
      status: 'error',
      code: parsed.success ? parsed.data : 'transient_io',
      message: error.message,
      retryable: error.code === 'request_failed' || error.code === 'machine_rpc_unavailable',
    };
  }

  if (method === 'ios-simulator/control')
    return {
      type: 'ios-simulator/control_response',
      sessionId: previewContext?.sessionId ?? '',
      success: false,
      error: 'failed',
      message: error.message,
    };

  if (method === 'android-emulator/control')
    return {
      type: 'android-emulator/control_response',
      sessionId: previewContext?.sessionId ?? '',
      success: false,
      error: 'failed',
      message: error.message,
    };

  if (method === 'session/preview-status')
    return {
      type: 'session/preview-status_response',
      sessionId: (previewContext?.sessionId ?? '') as SessionId,
      success: false,
      error: 'internal_error',
      message: `${error.code}: ${error.message}`,
    };

  if (method === 'session/preview-create') {
    return {
      type: 'session/preview-create_response',
      sessionId: (previewContext?.sessionId ?? '') as SessionPreviewCreateResponse['sessionId'],
      success: false,
      error: 'internal_error',
      message: `${error.code}: ${error.message}`,
    };
  }

  if (method === 'local-project/git-state') {
    return {
      type: 'local-project/git-state_response',
      machineId,
      workspaceId: localProjectContext?.workspaceId ?? '',
      localProjectId: (localProjectContext?.localProjectId ?? '') as LocalProjectId,
      success: false,
      error: error.code,
      message: error.message,
    };
  }

  if (method === 'local-project/list-branches') {
    return {
      type: 'local-project/list-branches_response',
      machineId,
      workspaceId: localProjectContext?.workspaceId ?? '',
      localProjectId: (localProjectContext?.localProjectId ?? '') as LocalProjectId,
      success: false,
      error: error.code,
      message: error.message,
    };
  }

  if (method === 'local-project/control') {
    return {
      ok: false,
      type: localProjectContext?.type ?? 'local-project/list',
      error: 'execution_failed',
      message: `${error.code}: ${error.message}`,
      data: error.data,
    };
  }

  return {
    type: 'session/preview-revoke_response',
    sessionId: (previewContext?.sessionId ?? '') as SessionPreviewRevokeResponse['sessionId'],
    success: false,
    error: 'internal_error',
    message: `${error.code}: ${error.message}`,
  };
};

type V3PendingReply = {
  key?: CryptoKey;
  popSignature?: string;
};

/** Authenticated errors also travel in result. A workspace peer can forge
 * transport errors and owner-derived envelopes, so neither completes a v3 read. */
async function parseV3Reply(
  response: LoroStreamsRpcResponse,
  pending: LoroStreamsRpcPendingRequest
): Promise<LoroMachineRpcResult | null> {
  const reply = pending.v3Reply;
  const owner = pending.codeCollabOwnerSessionId;
  const codeCollabV3Context = pending.codeCollabV3Context;
  if (!reply?.key || !reply.popSignature || !owner || response.error) return null;
  const parsedEnvelope = CodeCollabV2RpcContentEnvelopeSchema.safeParse(response.result);
  if (!parsedEnvelope.success) return null;
  const envelope = parsedEnvelope.data;
  if (envelope.ownerSessionId !== owner || envelope.keyId !== deriveCodeCollabV2ContentKeyId(owner))
    return null;
  const iv = base64UrlToBytes(envelope.iv);
  const body = base64UrlToBytes(envelope.ciphertext);
  if (
    iv.length !== 12 ||
    bytesToBase64Url(iv) !== envelope.iv ||
    bytesToBase64Url(body) !== envelope.ciphertext
  )
    return null;
  const bytes = await getSubtleCryptoOrThrow().decrypt(
    {
      name: 'AES-GCM',
      iv: copyToArrayBuffer(iv),
      additionalData: sharedRpcTextEncoder.encode(`lody.rpc.reply.v1\0${reply.popSignature}`),
    },
    reply.key,
    copyToArrayBuffer(body)
  );
  const decrypted: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (response.method === 'code-collab/v3-query') {
    if (!codeCollabV3Context?.queryRequest) return null;
    const parsed = safeParseCodeCollabV3QueryResponseForRequest(
      codeCollabV3Context.queryRequest,
      decrypted
    );
    return parsed.success ? parsed.data : null;
  }
  if (response.method === 'code-collab/v3-read') {
    if (!codeCollabV3Context?.readRequest) return null;
    const parsed = safeParseCodeCollabV3ReadResponseForRequest(
      codeCollabV3Context.readRequest,
      decrypted
    );
    return parsed.success ? parsed.data : null;
  }
  if (response.method === 'code-collab/v3-diff') {
    if (!codeCollabV3Context?.diffRequest) return null;
    const parsed = safeParseCodeCollabV3DiffResponseForRequest(
      codeCollabV3Context.diffRequest,
      decrypted
    );
    return parsed.success ? parsed.data : null;
  }
  if (response.method === 'code-collab/v3-save') {
    if (!codeCollabV3Context?.saveRequest) return null;
    const parsed = safeParseCodeCollabV3SaveResponseForRequest(
      codeCollabV3Context.saveRequest,
      decrypted
    );
    return parsed.success ? parsed.data : null;
  }
  if (response.method === 'code-collab/v3-diff-read') {
    if (!codeCollabV3Context?.diffReadRequest) return null;
    const parsed = safeParseCodeCollabV3DiffReadResponseForRequest(
      codeCollabV3Context.diffReadRequest,
      decrypted
    );
    return parsed.success ? parsed.data : null;
  }

  return null;
}

const parseRpcSuccessResult = async (
  response: LoroStreamsRpcResponse,
  expectedCodeCollabOwnerSessionId?: string
): Promise<LoroMachineRpcResult | null> => {
  if (isCodeCollabV3RemoteMethod(response.method)) return null;
  if (response.result === undefined) {
    return null;
  }
  const progress = MachineAcpBinaryProgressMessageSchema.safeParse(response.result);
  if (progress.success) {
    return progress.data as MachineAcpBinaryProgressMessage;
  }
  const authenticationProgress = MachineAcpAuthenticationProgressMessageSchema.safeParse(
    response.result
  );
  if (authenticationProgress.success) {
    return authenticationProgress.data as MachineAcpAuthenticationProgressMessage;
  }
  if (response.method === 'machine/status') {
    const parsed = MachineStatusResponseSchema.safeParse(response.result);
    return parsed.success ? (parsed.data as MachineStatusResponse) : null;
  }

  if (response.method === 'machine/preview-control') {
    const parsed = MachinePreviewControlResponseSchema.safeParse(response.result);
    return parsed.success ? (parsed.data as MachinePreviewControlResponse) : null;
  }
  if (response.method === 'machine/automation-control') {
    const parsed = remoteAutomationHandshakeSchema.safeParse(response.result);
    return parsed.success ? parsed.data : null;
  }
  if (response.method === 'machine/ping') {
    const parsed = MachinePingResponseSchema.safeParse(response.result);
    return parsed.success ? (parsed.data as MachinePingResponse) : null;
  }
  if (response.method === 'machine/restart') {
    const parsed = MachineRestartResponseSchema.safeParse(response.result);
    return parsed.success ? (parsed.data as MachineRestartResponse) : null;
  }
  if (response.method === 'machine/upgrade') {
    const parsed = MachineUpgradeResponseSchema.safeParse(response.result);
    return parsed.success ? (parsed.data as MachineUpgradeResponse) : null;
  }
  if (response.method === 'machine/provider-rate-limits-refresh') {
    const parsed = MachineProviderRateLimitsRefreshResponseSchema.safeParse(response.result);
    return parsed.success ? (parsed.data as MachineProviderRateLimitsRefreshResponse) : null;
  }
  if (response.method === 'machine/acp-capabilities-refresh') {
    const parsed = MachineAcpCapabilitiesRefreshResponseSchema.safeParse(response.result);
    return parsed.success ? (parsed.data as MachineAcpCapabilitiesRefreshResponse) : null;
  }
  if (response.method === 'machine/acp-authenticate') {
    const parsed = MachineAcpAuthenticateResponseSchema.safeParse(response.result);
    return parsed.success ? (parsed.data as MachineAcpAuthenticateResponse) : null;
  }
  if (isSealedControlRpcMethod(response.method)) {
    const parsed = SEALED_CONTROL_RESPONSE_SCHEMAS[response.method].safeParse(response.result);
    return parsed.success ? parsed.data : null;
  }
  if (response.method === 'machine/agent-config') {
    const parsed = AgentConfigRpcResultSchema.safeParse(response.result);
    return parsed.success ? parsed.data : null;
  }
  if (response.method === 'machine/acp-binary-status') {
    const parsed = MachineAcpBinaryStatusResponseSchema.safeParse(response.result);
    return parsed.success ? (parsed.data as MachineAcpBinaryStatusResponse) : null;
  }
  if (response.method === 'machine/acp-binary-install') {
    const parsed = MachineAcpBinaryInstallResponseSchema.safeParse(response.result);
    return parsed.success ? (parsed.data as MachineAcpBinaryInstallResponse) : null;
  }
  if (response.method === 'machine/memory') {
    const parsed = MemoryProviderResponseSchema.safeParse(response.result);
    return parsed.success ? parsed.data : null;
  }
  if (response.method === 'machine/memory-repo') {
    const parsed = MachineMemoryRepoResponseSchema.safeParse(response.result);
    return parsed.success ? parsed.data : null;
  }
  if (response.method === 'machine/pi-extensions') {
    const parsed = MachinePiExtensionsResponseSchema.safeParse(response.result);
    return parsed.success ? (parsed.data as MachinePiExtensionsResponse) : null;
  }
  if (response.method === 'machine/bug-report') {
    const parsed = MachineBugReportResponseSchema.safeParse(response.result);
    return parsed.success ? (parsed.data as MachineBugReportResponse) : null;
  }
  if (response.method === 'session/cancel') {
    const parsed = SessionCancelResponseSchema.safeParse(response.result);
    return parsed.success ? (parsed.data as SessionCancelResponse) : null;
  }
  if (response.method === 'session/live-status') {
    const parsed = LoroSessionLiveStatusRpcResponseSchema.safeParse(response.result);
    return parsed.success ? parsed.data : null;
  }
  if (response.method === 'session/withdraw-input') {
    const parsed = SessionWithdrawInputResponseSchema.safeParse(response.result);
    return parsed.success ? parsed.data : null;
  }
  if (response.method === 'session/steer') {
    const parsed = SessionSteerResponseSchema.safeParse(response.result);
    return parsed.success ? (parsed.data as SessionSteerResponse) : null;
  }
  if (response.method === 'session/goal') {
    const parsed = SessionGoalResponseSchema.safeParse(response.result);
    return parsed.success ? (parsed.data as SessionGoalResponse) : null;
  }
  if (response.method === 'session/terminate') {
    const parsed = SessionTerminateResponseSchema.safeParse(response.result);
    return parsed.success ? (parsed.data as SessionTerminateResponse) : null;
  }
  if (response.method === 'session/fork') {
    const parsed = SessionForkResponseSchema.safeParse(response.result);
    return parsed.success ? (parsed.data as SessionForkResponse) : null;
  }
  if (response.method === 'session/generate-title') {
    const parsed = SessionGenerateTitleResponseSchema.safeParse(response.result);
    return parsed.success ? (parsed.data as SessionGenerateTitleResponse) : null;
  }
  if (response.method === 'session/edit-and-resend') {
    const parsed = SessionEditAndResendResponseSchema.safeParse(response.result);
    return parsed.success ? (parsed.data as SessionEditAndResendResponse) : null;
  }
  if (response.method === 'session/queue-operation') {
    const parsed = SessionQueueOperationResponseSchema.safeParse(response.result);
    return parsed.success ? parsed.data : null;
  }
  if (response.method === 'session/dispatch-turn') {
    const parsed = SessionDispatchTurnResponseSchema.safeParse(response.result);
    return parsed.success ? (parsed.data as SessionDispatchTurnResponse) : null;
  }
  if (isOwnerScopedEncryptedRpcMethod(response.method)) {
    const envelope = CodeCollabV2RpcContentEnvelopeSchema.safeParse(response.result);
    if (!envelope.success) {
      return null;
    }
    const decrypted = await decryptCodeCollabV2RpcPayload(
      envelope.data,
      expectedCodeCollabOwnerSessionId
    );
    if (response.method === 'session/automation-control') {
      const parsed = remoteAutomationEncryptedResponseSchema.safeParse(decrypted);
      return parsed.success ? parsed.data : null;
    }
    if (response.method === 'session/history-read') {
      const parsed = SessionHistoryReadResponseSchema.safeParse(decrypted);
      return parsed.success ? (parsed.data as SessionHistoryReadResponse) : null;
    }
    if (
      response.method === 'session/history-subscribe' ||
      response.method === 'session/history-unsubscribe'
    ) {
      const parsed = SessionHistorySubscriptionResponseSchema.safeParse(decrypted);
      return parsed.success ? (parsed.data as SessionHistorySubscriptionResponse) : null;
    }
    if (response.method === 'session/history-write') {
      const parsed = SessionHistoryWriteResponseSchema.safeParse(decrypted);
      return parsed.success ? (parsed.data as SessionHistoryWriteResponse) : null;
    }
    if (response.method === 'file/download-chunk') {
      const parsed = FileDownloadResponseSchema.safeParse(decrypted);
      return parsed.success ? parsed.data : null;
    }
    if (response.method === 'file/preview') {
      const previewParsed = FilePreviewV3ResponseSchema.safeParse(decrypted);
      return previewParsed.success ? previewParsed.data : null;
    }
    if (response.method === 'file/list-dir') {
      const listParsed = SessionDirectoryListResponseSchema.safeParse(decrypted);
      return listParsed.success ? listParsed.data : null;
    }
    const methodSchema =
      response.method === 'code-collab/open-diff-manifest'
        ? CodeCollabOpenDiffManifestResponseSchema
        : response.method === 'code-collab/read-blob'
          ? CodeCollabReadBlobResponseSchema
          : response.method === 'code-collab/search-files'
            ? CodeCollabV2SearchFilesOkSchema
            : response.method === 'code-collab/list-dir'
              ? CodeCollabV2ListDirOkSchema
              : response.method === 'code-collab/check-paths'
                ? CodeCollabV2CheckPathsOkSchema
                : null;
    if (methodSchema) {
      const parsed = methodSchema.safeParse(decrypted);
      if (parsed.success) return parsed.data;
      const error = CodeCollabV2ErrorSchema.safeParse(decrypted);
      return error.success ? error.data : null;
    }
    const parsed = CodeCollabV2RpcResponseSchema.safeParse(decrypted);
    return parsed.success ? parsed.data : null;
  }
  if (response.method === 'ios-simulator/control') {
    const parsed = IosSimulatorRemoteResponseSchema.safeParse(response.result);
    return parsed.success ? parsed.data : null;
  }
  if (response.method === 'android-emulator/control') {
    const parsed = AndroidEmulatorRemoteResponseSchema.safeParse(response.result);
    return parsed.success ? parsed.data : null;
  }
  if (response.method === 'session/preview-status') {
    const parsed = SessionPreviewStatusResponseSchema.safeParse(response.result);
    return parsed.success ? parsed.data : null;
  }
  if (response.method === 'session/preview-create') {
    const parsed = SessionPreviewCreateResponseSchema.safeParse(response.result);
    return parsed.success ? (parsed.data as SessionPreviewCreateResponse) : null;
  }
  if (response.method === 'project/probe-local-member') {
    const parsed = ProjectProbeLocalMemberResultSchema.safeParse(response.result);
    return parsed.success ? parsed.data : null;
  }
  if (response.method === 'local-project/git-state') {
    const parsed = LoroLocalProjectGitStateRpcResponseSchema.safeParse(response.result);
    return parsed.success ? (parsed.data as LocalProjectGitStateRpcResponse) : null;
  }
  if (response.method === 'local-project/list-branches') {
    const parsed = LoroLocalProjectListBranchesRpcResponseSchema.safeParse(response.result);
    return parsed.success ? (parsed.data as LocalProjectListBranchesRpcResponse) : null;
  }
  if (response.method === 'local-project/control') {
    const parsed = LocalProjectControlResponseSchema.safeParse(response.result);
    return parsed.success ? (parsed.data as LocalProjectControlResponse) : null;
  }
  const parsed = SessionPreviewRevokeResponseSchema.safeParse(response.result);
  return parsed.success ? (parsed.data as SessionPreviewRevokeResponse) : null;
};

export type LoroStreamsMachineRpcRawOutcome =
  | { readonly ok: true; readonly result: unknown }
  | {
      readonly ok: false;
      readonly error: string;
      readonly code?: string;
      readonly data?: unknown;
    };

export type LoroStreamsRpcPendingRegistration = {
  ownerId?: string;
  machineId: string;
  method: LoroStreamsRpcMethod;
  timeoutMs: number;
  onRawResponse?: (outcome: LoroStreamsMachineRpcRawOutcome) => void;
  refreshContext?: {
    configId: AgentConfigId;
    cliType: RpcAgentConfigCliType;
    agentType: string;
  };
  pingContext?: { requestId: string };
  lifecycleContext?: { requestId: string; targetVersion?: string };
  binaryContext?: { agentType: string; requestId?: string };
  cancelContext?: { sessionId: string };
  forkContext?: { sourceSessionId: string; targetSessionId: string };
  editAndResendContext?: { sessionId: string; replacementUserTurnId: string };
  steerContext?: { sessionId: string; userTurnId: string };
  goalContext?: { sessionId: string; action: SessionGoalAction };
  previewContext?: { sessionId: string };
  localProjectContext?: {
    workspaceId?: string;
    localProjectId?: string;
    type?: LocalProjectControlRequest['type'];
  };
  dispatchContext?: { sessionId: string; userTurnId: string };
  historyContext?: { sessionId: string; operation?: SessionHistoryWriteOperation };
  codeCollabOwnerSessionId?: string;
  v3Reply?: V3PendingReply;
  codeCollabV3Context?: {
    readonly queryRequest?: CodeCollabV3QueryRequest;
    readonly readRequest?: CodeCollabV3ReadRequest;
    readonly diffRequest?: CodeCollabV3DiffRequest;
    readonly diffReadRequest?: CodeCollabV3DiffReadRequest;
    readonly saveRequest?: CodeCollabV3SaveRequest;
  };
  onAcpBinaryProgress?: (message: MachineAcpBinaryProgressMessage) => void;
  onAcpAuthenticationProgress?: (message: MachineAcpAuthenticationProgressMessage) => void;
  historySubscription?: {
    sessionId: SessionId;
    id: string;
    onPublication?: (publication: SessionHistoryPublication) => void;
  };
  startedAtMs: number;
};

export type LoroStreamsRpcPendingRequest = LoroStreamsRpcPendingRegistration & {
  appendFinishedAtMs?: number;
  responseRecoveryAtMs?: number;
  resolve: (value: LoroMachineRpcResult | null) => void;
  timeoutId: ReturnType<typeof setTimeout>;
  /**
   * When the current `timeoutId` was armed. `startedAtMs` still marks the
   * request, so traces can report the whole wait and the silent tail of it
   * separately.
   */
  timeoutArmedAtMs: number;
  /** Progress frames seen for this request, for the timeout trace. */
  progressFrames: number;
};

/** Renew a stalled response read before an interactive input's RPC expires. */
export const HISTORY_INPUT_RESPONSE_RECOVERY_MS = 2_000;
const RESPONSE_PROBE_INTERVAL_MS = 10_000;

export class LoroStreamsRpcResponseDispatcher {
  readonly responseStreamId: string;
  private readonly responseState: LoroJsonStreamState = {
    nextOffset: LORO_JSON_STREAM_START_OFFSET,
  };
  private readonly pending = new Map<string, LoroStreamsRpcPendingRequest>();
  private readonly stopController = new AbortController();
  private readonly liveModePolicy: LoroStreamsLiveModePolicy | undefined;
  /** Aborts only the current live read so a transport switch takes effect now. */
  private currentReadController: AbortController | null = null;
  private requestProbe?: (source: 'wake' | 'append' | 'recovery') => void;
  private nextProbeAtMs = 0;
  private nextDeadlineProbeAtMs = 0;
  private interruptedRetry?: { retryAt: number; probeAt: number; woken: boolean };
  private lastReportedTransport: LoroStreamsLiveTransport | undefined;
  private startedPromise: Promise<void> | null = null;
  private stopped = false;
  private readonly shouldPrecreateResponseStream: boolean;
  private responseStreamEnsured = false;
  private responseRecoveryTimer: ReturnType<typeof setTimeout> | undefined;
  private responseRecoveryAtMs: number | undefined;

  constructor(
    private readonly options: {
      workspaceId: string;
      streamClient: LoroStreamsJsonStreamClient;
      responseStreamId?: string;
      logger?: LoggerLike;
      retentionSeconds?: number;
      logLabel?: string;
      trace?: LoroStreamsMachineRpcTrace;
      /**
       * SSE-first live transport with a bounded long-poll fallback. Omit to
       * keep the stream client's static `liveMode`.
       */
      liveModePolicy?: LoroStreamsLiveModePolicy;
      precreateResponseStream?: boolean;
    }
  ) {
    this.shouldPrecreateResponseStream =
      options.responseStreamId === undefined || options.precreateResponseStream === true;
    this.responseStreamId =
      options.responseStreamId ??
      `${getLoroWorkspaceRpcResponseStreamId(options.workspaceId)}:${crypto.randomUUID()}`;
    this.liveModePolicy = options.liveModePolicy;
    this.lastReportedTransport = options.liveModePolicy?.getDiagnostics().transport;
  }

  /** Selected live transport and why, for diagnostics. */
  getLiveModeDiagnostics(): LoroStreamsLiveModeDiagnostics | null {
    return this.liveModePolicy?.getDiagnostics() ?? null;
  }

  getResponseStreamId(): string {
    return this.responseStreamId;
  }

  async start(): Promise<void> {
    if (this.startedPromise) {
      return await this.startedPromise;
    }

    this.startedPromise = (async () => {
      // Response streams are per-client and are created lazily by the response
      // loop or by the server-side append fallback if the first response wins.
      void this.runResponseLoop();
    })();

    return await this.startedPromise;
  }

  /**
   * Registers a pending call under an INACTIVITY deadline, not an absolute one.
   *
   * `timeoutMs` is a backstop for a daemon that died without replying, so it
   * has to measure silence. An absolute timer measures the machine's work
   * instead, and then a request the machine is actively reporting progress on
   * expires anyway — which is the failure the budget in
   * `@lody/shared/acp-startup-budget` claims cannot happen. Every progress
   * frame re-arms the timer through {@link renewPending}; that machine is by
   * definition alive, and the deadline for the work itself is the machine's,
   * not ours.
   */
  registerPending(
    requestId: string,
    registration: LoroStreamsRpcPendingRegistration
  ): Promise<LoroMachineRpcResult | null> {
    return new Promise<LoroMachineRpcResult | null>((resolve) => {
      this.pending.set(requestId, {
        ...registration,
        resolve,
        timeoutId: this.armTimeout(requestId, registration),
        timeoutArmedAtMs: Date.now(),
        progressFrames: 0,
      });
    });
  }

  private armTimeout(
    requestId: string,
    registration: LoroStreamsRpcPendingRegistration
  ): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      const pending = this.takePending(requestId);
      const now = Date.now();
      this.traceResponse('machine rpc transport response timeout', {
        workspaceId: this.options.workspaceId,
        machineId: registration.machineId,
        method: registration.method,
        rpcRequestId: requestId,
        timeoutMs: registration.timeoutMs,
        elapsedMs: now - registration.startedAtMs,
        // The two numbers that separate "never started" from "went quiet
        // halfway": how long the machine had been silent, and whether it had
        // said anything at all before that.
        silentMs: pending === null ? undefined : now - pending.timeoutArmedAtMs,
        progressFrames: pending?.progressFrames,
        responseAfterAppendMs:
          pending?.appendFinishedAtMs === undefined ? undefined : now - pending.appendFinishedAtMs,
        responseStreamId: this.responseStreamId,
      });
      // A timed-out call with no response is the only signal that an SSE
      // connection is open but not delivering appends; the transport-level
      // read looks perfectly healthy in that failure.
      this.noteLiveModeResponseTimeout();
      if (
        pending?.historyContext &&
        (registration.method === 'session/history-read' ||
          registration.method === 'session/history-write')
      ) {
        pending.resolve(
          historyRpcFailureResponse(
            registration.method,
            pending.historyContext,
            {
              code: 'response_timeout',
              message: 'No history RPC response arrived before the request deadline.',
            },
            {
              source: 'transport',
              code: 'response_timeout',
              requestId,
              machineId: registration.machineId,
            }
          )
        );
      } else {
        pending?.resolve(null);
      }
    }, registration.timeoutMs);
  }

  /**
   * Restarts the inactivity deadline after a progress frame.
   *
   * Only frames that belong to a live pending call reach this, so a stale or
   * unknown id cannot hold a request open.
   */
  private renewPending(requestId: string, pending: LoroStreamsRpcPendingRequest): void {
    clearTimeout(pending.timeoutId);
    pending.timeoutId = this.armTimeout(requestId, pending);
    pending.timeoutArmedAtMs = Date.now();
    pending.progressFrames += 1;
  }

  markAppendFinished(requestId: string, appendFinishedAtMs: number = Date.now()): void {
    const pending = this.pending.get(requestId);
    if (pending) {
      pending.appendFinishedAtMs = appendFinishedAtMs;
      const isFastRecoveryCandidate =
        (pending.method === 'session/history-write' &&
          (pending.historyContext?.operation === 'accept_input_and_dispatch' ||
            pending.historyContext?.operation === 'accept_input')) ||
        pending.method === 'machine/preview-control' ||
        pending.method === 'machine/automation-control' ||
        pending.method === 'session/preview-status';
      if (
        this.liveModePolicy &&
        !this.liveModePolicy.getDiagnostics().pinned &&
        isFastRecoveryCandidate
      ) {
        pending.responseRecoveryAtMs = appendFinishedAtMs + HISTORY_INPUT_RESPONSE_RECOVERY_MS;
        this.scheduleResponseRecovery();
      } else if (pending.method !== 'session/history-subscribe') {
        this.requestProbe?.('append');
      }
    }
  }

  private scheduleResponseRecovery(): void {
    let nextAtMs: number | undefined;
    for (const pending of this.pending.values()) {
      const due = pending.responseRecoveryAtMs;
      if (due !== undefined) nextAtMs = Math.min(nextAtMs ?? due, due);
    }
    if (this.responseRecoveryAtMs === nextAtMs) return;
    if (this.responseRecoveryTimer !== undefined) clearTimeout(this.responseRecoveryTimer);
    this.responseRecoveryTimer = undefined;
    this.responseRecoveryAtMs = nextAtMs;
    if (this.stopped || nextAtMs === undefined) return;
    this.responseRecoveryTimer = setTimeout(
      () => {
        this.responseRecoveryTimer = undefined;
        this.responseRecoveryAtMs = undefined;
        if (this.stopped) return;
        // One renewal covers all currently appended inputs. They retain their
        // original deadlines and identities; never restart the read per input.
        for (const [requestId, pending] of this.pending) {
          if (pending.responseRecoveryAtMs === undefined) continue;
          pending.responseRecoveryAtMs = undefined;
          try {
            this.options.trace?.('machine rpc transport pending input recovery', {
              workspaceId: this.options.workspaceId,
              machineId: pending.machineId,
              method: pending.method,
              rpcRequestId: requestId,
              responseAfterAppendMs:
                pending.appendFinishedAtMs === undefined
                  ? undefined
                  : Date.now() - pending.appendFinishedAtMs,
              responseStreamId: this.responseStreamId,
            });
          } catch {
            /* A diagnostic sink cannot prevent response recovery. */
          }
        }
        try {
          this.liveModePolicy?.recoverPendingWrite();
          this.reportLiveModeChange();
        } catch {
          /* Policy notifications are diagnostic, not an input failure. */
        }
        // Renew an already long-polling read too: its connection may be stuck.
        // The same dispatcher still owns offsets and pending calls.
        this.requestProbe?.('recovery');
        this.currentReadController?.abort();
      },
      Math.max(0, nextAtMs - Date.now())
    );
  }

  takePending(requestId: string): LoroStreamsRpcPendingRequest | null {
    const pending = this.pending.get(requestId);
    if (!pending) {
      return null;
    }
    clearTimeout(pending.timeoutId);
    this.pending.delete(requestId);
    if (pending.responseRecoveryAtMs !== undefined) this.scheduleResponseRecovery();
    return pending;
  }

  cancelPendingForOwner(ownerId: string): void {
    for (const [requestId, pending] of this.pending.entries()) {
      if (pending.ownerId !== ownerId) {
        continue;
      }
      clearTimeout(pending.timeoutId);
      pending.resolve(null);
      this.pending.delete(requestId);
    }
    this.scheduleResponseRecovery();
  }

  /**
   * Renew the active live response read after a wake/online edge so a half-open
   * SSE/long-poll/WS connection cannot stall subsequent interactive RPCs.
   * Preserves response offsets, pending calls, and policy failure counters.
   */
  wake(): void {
    if (this.stopped || !this.startedPromise) {
      return;
    }
    this.requestProbe?.('wake');
    this.currentReadController?.abort();
  }

  private waitForResponseRetry(
    readStartedAt: number,
    retryMs: number,
    retryAfterMs: number
  ): Promise<void> {
    const stop = this.stopController.signal;
    return new Promise((resolve) => {
      if (stop.aborted) return resolve();
      const failedAt = Date.now();
      const serverAt = failedAt + retryAfterMs;
      const resume = this.interruptedRetry;
      this.interruptedRetry = undefined;
      const retryAt = Math.max(resume?.retryAt ?? failedAt + retryMs, serverAt);
      const earliestProbe = Math.max(serverAt, this.nextProbeAtMs);
      const deadlineFloor = Math.max(serverAt, readStartedAt + 1_000, this.nextDeadlineProbeAtMs);
      let probeAt = Math.max(
        earliestProbe,
        resume?.probeAt ?? readStartedAt + RESPONSE_PROBE_INTERVAL_MS
      );
      let woken = resume?.woken ?? false;
      let timer: ReturnType<typeof setTimeout>;
      const finish = () => {
        clearTimeout(timer);
        stop.removeEventListener('abort', finish);
        this.requestProbe = undefined;
        resolve();
      };
      const schedule = () => {
        clearTimeout(timer);
        const now = Date.now();
        if (now >= retryAt) return finish();
        let next = woken ? Math.min(retryAt, probeAt) : retryAt;
        let deadlineProbe = Infinity;
        for (const pending of this.pending.values()) {
          if (
            pending.appendFinishedAtMs === undefined ||
            pending.method === 'session/history-subscribe' ||
            pending.responseRecoveryAtMs !== undefined
          )
            continue;
          const expires = pending.timeoutArmedAtMs + pending.timeoutMs;
          if (expires <= now) continue;
          next = Math.min(next, probeAt);
          const reserve = Math.min(2_000, Math.floor(pending.timeoutMs / 3));
          const at = Math.max(deadlineFloor, expires - reserve);
          if (at < expires) deadlineProbe = Math.min(deadlineProbe, at);
        }
        const due = Math.min(next, deadlineProbe);
        if (due > now) {
          timer = setTimeout(due === retryAt ? finish : schedule, due - now);
          return;
        }
        if (deadlineProbe < next) {
          this.interruptedRetry = { retryAt, probeAt, woken };
          this.nextDeadlineProbeAtMs = now + RESPONSE_PROBE_INTERVAL_MS;
        } else {
          this.nextProbeAtMs = now + RESPONSE_PROBE_INTERVAL_MS;
        }
        finish();
      };
      stop.addEventListener('abort', finish, { once: true });
      this.requestProbe = (source) => {
        woken ||= source === 'wake';
        if (source !== 'append' || retryMs > RESPONSE_PROBE_INTERVAL_MS) probeAt = earliestProbe;
        schedule();
      };
      schedule();
    });
  }

  stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    if (this.responseRecoveryTimer !== undefined) clearTimeout(this.responseRecoveryTimer);
    this.responseRecoveryTimer = undefined;
    this.responseRecoveryAtMs = undefined;
    this.stopController.abort();
    for (const [requestId, pending] of this.pending.entries()) {
      clearTimeout(pending.timeoutId);
      pending.resolve(null);
      this.pending.delete(requestId);
    }
  }

  private noteLiveModeResponseTimeout(): void {
    if (!this.liveModePolicy) {
      return;
    }
    this.liveModePolicy.noteResponseTimeout();
    if (!this.reportLiveModeChange()) {
      return;
    }
    // Cut the current read short so the fallback transport applies immediately
    // instead of after the next server-side close. Offsets live in
    // `responseState` and pending calls in `pending`, so neither is disturbed.
    this.currentReadController?.abort();
  }

  /** Logs/traces a transport switch. Returns whether the transport changed. */
  private reportLiveModeChange(): boolean {
    const diagnostics = this.liveModePolicy?.getDiagnostics();
    if (!diagnostics || diagnostics.transport === this.lastReportedTransport) {
      return false;
    }
    this.lastReportedTransport = diagnostics.transport;
    const label = this.options.logLabel ?? this.options.workspaceId;
    this.traceResponse('machine rpc live transport changed', {
      workspaceId: this.options.workspaceId,
      responseStreamId: this.responseStreamId,
      ...diagnostics,
    });
    this.warn(
      `[rpc-client:${label}] live transport -> ${diagnostics.transport} (${diagnostics.reason})`
    );
    return true;
  }

  private traceResponse(event: string, details: Record<string, unknown>): void {
    try {
      this.options.trace?.(event, details);
    } catch {
      // Diagnostic sinks cannot own completion of the shared read or its calls.
    }
  }

  private warn(message: string): void {
    try {
      this.options.logger?.warn?.(message);
    } catch {
      return;
    }
  }

  private async runResponseLoop(): Promise<void> {
    let retryMs = 1_000;
    let committedPosition = 0;
    let notifications = new WeakMap<LoroStreamsRpcPendingRequest, number>();
    let resetAttempted = false;
    while (!this.stopped) {
      const readStartedAt = Date.now();
      const startOffset = this.responseState.nextOffset;
      let position = committedPosition;
      let retryAfterMs = 0;
      // One controller per read iteration: `stop()` ends the loop, while a
      // transport switch only aborts the read in flight.
      const readController = new AbortController();
      const onStop = (): void => readController.abort();
      this.stopController.signal.addEventListener('abort', onStop, { once: true });
      this.currentReadController = readController;
      const retentionSeconds = normalizeRetentionSeconds(
        this.options.retentionSeconds ?? LORO_STREAMS_RPC_RETENTION_SECONDS
      );
      const useWsAutoCreate =
        this.shouldPrecreateResponseStream &&
        this.options.streamClient.webSocketEnabled === true &&
        isInitialJsonStreamOffset(this.responseState.nextOffset);
      try {
        if (this.shouldPrecreateResponseStream && !this.responseStreamEnsured && !useWsAutoCreate) {
          await this.options.streamClient.ensureJsonStream(
            this.responseStreamId,
            this.options.retentionSeconds ?? LORO_STREAMS_RPC_RETENTION_SECONDS
          );
          this.responseStreamEnsured = true;
        }
        await this.options.streamClient.readJsonLive(
          this.responseStreamId,
          { ...this.responseState },
          async (batch) => {
            // The SDK splits JSON pages into events at the starting offset
            // until the last item. A retry may group that same prefix differently.
            for (const [index, raw] of batch.messages.entries()) {
              if (this.stopped) return;
              await this.handleRawResponse(raw, {
                notifications,
                position: ++position,
                rawByteLength: batch.messageByteLengths?.[index],
              });
            }
            if (
              batch.nextOffset !== undefined &&
              batch.nextOffset !== this.responseState.nextOffset
            ) {
              this.responseStreamEnsured = true;
              this.responseState.nextOffset = batch.nextOffset;
              this.responseState.cursor = batch.cursor;
              committedPosition = position;
              retryMs = 1_000;
              this.nextProbeAtMs = 0;
              this.nextDeadlineProbeAtMs = 0;
              this.interruptedRetry = undefined;
              resetAttempted = false;
            }
          },
          {
            retryOwner: 'response-dispatcher',
            signal: readController.signal,
            modePolicy: this.liveModePolicy,
            ...(useWsAutoCreate
              ? {
                  autoCreate: {
                    contentType: JSON_STREAM_CONTENT_TYPE,
                    ...(retentionSeconds !== undefined ? { ttlSeconds: retentionSeconds } : {}),
                  },
                }
              : {}),
          }
        );
        if (readController.signal.aborted || this.responseState.nextOffset !== startOffset)
          continue;
      } catch (error) {
        if (this.stopped) return;
        if (readController.signal.aborted) continue;

        let failure: unknown = error;
        const recovery =
          error instanceof LoroStreamsGatewayError ? classifyJsonStreamReadFailure(error) : 'none';
        if (recovery !== 'none') {
          try {
            if (recovery === 'recreate_and_reset') {
              this.responseStreamEnsured = false;
              await this.options.streamClient.ensureJsonStream(
                this.responseStreamId,
                this.options.retentionSeconds ?? LORO_STREAMS_RPC_RETENTION_SECONDS
              );
              this.responseStreamEnsured = true;
            }
            resetJsonStreamReadState(this.responseState);
            committedPosition = 0;
            notifications = new WeakMap();
            if (!resetAttempted) {
              resetAttempted = true;
              continue;
            }
          } catch (ensureError) {
            failure = ensureError;
          }
        }

        const message = failure instanceof Error ? failure.message : String(failure);
        this.warn(
          `[rpc-client:${this.options.logLabel ?? this.options.workspaceId}] response loop error: ${message}`
        );
        if (failure instanceof LoroStreamsGatewayError && failure.retryAfterMs !== undefined) {
          retryAfterMs = Math.min(3_600_000, failure.retryAfterMs);
        }
      } finally {
        this.stopController.signal.removeEventListener('abort', onStop);
        this.currentReadController = null;
        this.reportLiveModeChange();
      }
      await this.waitForResponseRetry(readStartedAt, retryMs, retryAfterMs);
      if (!this.interruptedRetry) retryMs = Math.min(60_000, retryMs * 2);
    }
  }

  private notify<T>(observer: ((value: T) => void) | undefined, value: T): void {
    if (!observer) return;
    const failed = () => this.warn('[rpc-client] response observer failed');
    try {
      const result: unknown = observer(value);
      if (result !== undefined) void Promise.resolve(result).catch(failed);
    } catch {
      failed();
    }
  }

  /** Receive one already target-authenticated response from the encrypted channel. */
  async acceptAuthenticatedResponse(raw: unknown): Promise<void> {
    await this.handleRawResponse(raw);
  }

  private async handleRawResponse(
    raw: unknown,
    delivery?: {
      notifications: WeakMap<LoroStreamsRpcPendingRequest, number>;
      position: number;
      rawByteLength?: number;
    }
  ): Promise<void> {
    const parsed = LoroStreamsRpcResponseSchema.safeParse(raw);
    if (!parsed.success) {
      this.warn(
        `[rpc-client:${this.options.logLabel ?? this.options.workspaceId}] ignored invalid RPC response`
      );
      return;
    }

    const pending = this.pending.get(parsed.data.id);
    if (!pending) {
      return;
    }

    if (
      (pending.historySubscription || isCodeCollabV3RemoteMethod(pending.method)) &&
      (pending.method !== parsed.data.method || pending.machineId !== parsed.data.machineId)
    )
      return;

    if (isCodeCollabV3RemoteMethod(pending.method)) {
      const effectiveByteLength = delivery?.rawByteLength ?? measureCodeCollabV3MessageBytes(raw);
      if (effectiveByteLength > CODE_COLLAB_V3_MAX_MESSAGE_BYTES) return;
      const result = await parseV3Reply(parsed.data, pending).catch(() => null);
      if (result && this.pending.get(parsed.data.id) === pending) {
        this.liveModePolicy?.noteResponseReceived();
        this.takePending(parsed.data.id)?.resolve(result);
      }
      return;
    }

    this.liveModePolicy?.noteResponseReceived();

    const receivedAtMs = Date.now();
    this.traceResponse('machine rpc transport response received', {
      workspaceId: this.options.workspaceId,
      machineId: parsed.data.machineId,
      method: parsed.data.method,
      rpcRequestId: parsed.data.id,
      elapsedMs: receivedAtMs - pending.startedAtMs,
      responseAfterAppendMs:
        pending.appendFinishedAtMs === undefined
          ? undefined
          : receivedAtMs - pending.appendFinishedAtMs,
      responseStreamId: this.responseStreamId,
    });

    const alreadyNotified = (): boolean => {
      if (!delivery) return false;
      if ((delivery.notifications.get(pending) ?? 0) >= delivery.position) return true;
      delivery.notifications.set(pending, delivery.position);
      return false;
    };

    if (pending.historySubscription) {
      const subscription = pending.historySubscription;
      const result = parsed.data.error
        ? ({
            type: 'session/history-subscription_response',
            sessionId: subscription.sessionId,
            subscriptionId: subscription.id,
            event: 'closed',
            error: parsed.data.error.code,
          } as const)
        : await parseRpcSuccessResult(parsed.data, pending.codeCollabOwnerSessionId).catch(
            () => null
          );
      if (
        this.pending.get(parsed.data.id) !== pending ||
        !result ||
        !('type' in result) ||
        result.type !== 'session/history-subscription_response' ||
        result.sessionId !== subscription.sessionId ||
        result.subscriptionId !== subscription.id
      )
        return;
      if (result.event === 'publication') {
        if (alreadyNotified()) return;
        this.notify(subscription.onPublication, result.publication);
      } else {
        this.takePending(parsed.data.id)?.resolve(result);
      }
      return;
    }

    if (!parsed.data.error) {
      const progress = MachineAcpBinaryProgressMessageSchema.safeParse(parsed.data.result);
      if (progress.success) {
        // The machine is alive and working. Restart the silence deadline
        // before handing the frame on, so a long runtime download cannot
        // expire the call that is reporting it.
        if (alreadyNotified()) return;
        this.renewPending(parsed.data.id, pending);
        this.notify(pending.onAcpBinaryProgress, progress.data as MachineAcpBinaryProgressMessage);
        return;
      }
      const authenticationProgress = MachineAcpAuthenticationProgressMessageSchema.safeParse(
        parsed.data.result
      );
      if (authenticationProgress.success) {
        if (alreadyNotified()) return;
        this.renewPending(parsed.data.id, pending);
        this.notify(
          pending.onAcpAuthenticationProgress,
          authenticationProgress.data as MachineAcpAuthenticationProgressMessage
        );
        return;
      }
    }

    const finalPending = this.takePending(parsed.data.id);
    if (!finalPending) {
      return;
    }

    if (finalPending.onRawResponse) {
      if (parsed.data.error) {
        this.notify(finalPending.onRawResponse, {
          ok: false,
          error: parsed.data.error.message,
          code: parsed.data.error.code,
          ...(parsed.data.error.data !== undefined ? { data: parsed.data.error.data } : {}),
        });
      } else {
        this.notify(finalPending.onRawResponse, { ok: true, result: parsed.data.result });
      }
      finalPending.resolve(null);
      return;
    }

    if (parsed.data.error) {
      let error = parsed.data.error;
      const encryptedErrorData = CodeCollabV2RpcContentEnvelopeSchema.safeParse(error.data);
      if (
        finalPending.codeCollabOwnerSessionId !== undefined &&
        isOwnerScopedEncryptedRpcMethod(parsed.data.method) &&
        encryptedErrorData.success
      ) {
        try {
          error = {
            ...error,
            data: await decryptCodeCollabV2RpcPayload(
              encryptedErrorData.data,
              finalPending.codeCollabOwnerSessionId
            ),
          };
        } catch {
          error = {
            code: 'invalid_result',
            message: 'Invalid encrypted RPC error payload',
          };
        }
      }
      finalPending.resolve(
        toLegacyRpcErrorResponse(
          parsed.data.method,
          parsed.data.machineId,
          error,
          finalPending.refreshContext,
          finalPending.pingContext,
          finalPending.lifecycleContext,
          finalPending.binaryContext,
          finalPending.cancelContext,
          finalPending.forkContext,
          finalPending.editAndResendContext,
          finalPending.steerContext,
          finalPending.goalContext,
          finalPending.previewContext,
          finalPending.localProjectContext,
          finalPending.dispatchContext,
          finalPending.historyContext,
          {
            source: error === parsed.data.error ? 'remote' : 'protocol',
            code: error.code,
            requestId: parsed.data.id,
            machineId: parsed.data.machineId,
          }
        )
      );
      return;
    }

    let result: LoroMachineRpcResult | null = null;
    try {
      result = await parseRpcSuccessResult(parsed.data, finalPending.codeCollabOwnerSessionId);
    } catch {
      result = null;
    }
    if (!result) {
      finalPending.resolve(
        toLegacyRpcErrorResponse(
          parsed.data.method,
          parsed.data.machineId,
          {
            code: 'invalid_result',
            message: 'Invalid RPC response payload',
          },
          finalPending.refreshContext,
          finalPending.pingContext,
          finalPending.lifecycleContext,
          finalPending.binaryContext,
          finalPending.cancelContext,
          finalPending.forkContext,
          finalPending.editAndResendContext,
          finalPending.steerContext,
          finalPending.goalContext,
          finalPending.previewContext,
          finalPending.localProjectContext,
          finalPending.dispatchContext,
          finalPending.historyContext,
          {
            source: 'protocol',
            code: 'invalid_result',
            requestId: parsed.data.id,
            machineId: parsed.data.machineId,
          }
        )
      );
      return;
    }

    finalPending.resolve(result);
  }
}

export class LoroStreamsMachineRpcClient {
  private readonly requestStreamId: string;
  private readonly responseDispatcher: LoroStreamsRpcResponseDispatcher;
  private readonly ownsResponseDispatcher: boolean;
  private readonly pendingOwnerId = crypto.randomUUID();
  private stopped = false;
  private readonly acpAuthorizationCodePublicKeys = new Map<string, RpcSecretPublicKeyV2>();
  constructor(
    private readonly options: {
      workspaceId: string;
      machineId: string;
      streamClient?: LoroStreamsJsonStreamClient;
      /** Sign the final ordinary envelope. Proxying would replace the signed request id. */
      signSessionControl?: (intent: string, requestId: string) => Promise<string>;
      /** Native-authorized encrypted read transport; ordinary Streams are never opened. */
      encryptedQuery?: (
        method: string,
        params: unknown,
        timeoutMs: number
      ) => Promise<E2eeQueryResult | null>;
      /**
       * Optional in-band proxy transport (for example, delegating through a running
       * local daemon). Returning `'fallback'` transparently starts and uses `streamClient`.
       */
      proxyCall?: (
        method: LoroStreamsRpcMethod,
        params: unknown,
        timeoutMs: number
      ) => Promise<LoroStreamsMachineRpcRawOutcome | null | 'fallback'>;
      responseDispatcher?: LoroStreamsRpcResponseDispatcher;
      logger?: LoggerLike;
      now?: () => number;
      rpcVersion?: string;
      retentionSeconds?: number;
      trace?: LoroStreamsMachineRpcTrace;
    }
  ) {
    this.requestStreamId = getLoroMachineRpcRequestStreamId(options.workspaceId, options.machineId);
    this.responseDispatcher =
      options.responseDispatcher ??
      new LoroStreamsRpcResponseDispatcher({
        workspaceId: options.workspaceId,
        streamClient: options.streamClient ?? {
          ensureJsonStream: async () => {
            throw new Error('e2ee_rpc_unavailable');
          },
          appendJson: async () => {
            throw new Error('e2ee_rpc_unavailable');
          },
          readJsonLive: async () => {
            throw new Error('e2ee_rpc_unavailable');
          },
        },
        responseStreamId: `${getLoroMachineRpcResponseStreamId(
          options.workspaceId,
          options.machineId
        )}:${crypto.randomUUID()}`,
        logger: options.logger,
        retentionSeconds: options.retentionSeconds,
        logLabel: options.machineId,
        trace: options.trace,
        precreateResponseStream: options.streamClient !== undefined,
      });
    this.ownsResponseDispatcher = options.responseDispatcher === undefined;
  }

  async start(): Promise<void> {
    if (this.stopped || this.options.encryptedQuery || this.options.proxyCall) return;
    await this.responseDispatcher.start();
  }

  /**
   * Forward an already-validated method/params pair over the configured
   * `streamClient` and `responseDispatcher`, returning the raw JSON-RPC outcome.
   */
  async callRaw(args: {
    method: LoroStreamsRpcMethod;
    params: unknown;
    timeoutMs: number;
    expiresAt?: number;
    signal?: AbortSignal;
  }): Promise<LoroStreamsMachineRpcRawOutcome | null> {
    if (this.stopped || args.signal?.aborted || isCodeCollabV3RemoteMethod(args.method))
      return null;
    if (!this.options.streamClient) throw new Error('RPC transport unavailable');
    await this.responseDispatcher.start();
    if (this.stopped || args.signal?.aborted) return null;

    const now = Math.round(this.options.now?.() ?? Date.now());
    const expiresAt = args.expiresAt ?? now + Math.max(0, args.timeoutMs);
    const timeoutMs = Math.max(0, expiresAt - now);
    if (args.expiresAt !== undefined && timeoutMs <= 0) return null;
    const requestId = crypto.randomUUID();
    const startedAtMs = Date.now();
    let rawOutcome: LoroStreamsMachineRpcRawOutcome | null = null;
    const promise = this.responseDispatcher.registerPending(requestId, {
      ownerId: this.pendingOwnerId,
      machineId: this.options.machineId,
      method: args.method,
      timeoutMs,
      onRawResponse: (outcome) => {
        rawOutcome = outcome;
      },
      startedAtMs,
    });

    const handleAbort = (): void => {
      this.responseDispatcher.takePending(requestId)?.resolve(null);
    };
    args.signal?.addEventListener('abort', handleAbort, { once: true });
    if (args.signal?.aborted) {
      handleAbort();
      return null;
    }

    try {
      const request = {
        jsonrpc: JSON_RPC_VERSION,
        id: requestId,
        rpcVersion: this.options.rpcVersion ?? LORO_STREAMS_RPC_VERSION,
        machineId: this.options.machineId,
        workspaceId: this.options.workspaceId,
        replyTo: this.responseDispatcher.getResponseStreamId(),
        sentAt: now,
        expiresAt,
        method: args.method,
        params: args.params,
      } as LoroStreamsRpcRequest;
      const streamClient = this.options.streamClient;
      const retryDelays = TRANSIENT_APPEND_RETRY_METHODS.has(request.method)
        ? TRANSIENT_GATEWAY_RETRY_DELAYS_MS
        : [];
      const appendPromise = (async () => {
        for (let attempt = 0; ; attempt += 1) {
          try {
            await streamClient.appendJson(this.requestStreamId, request);
            break;
          } catch (error) {
            const baseDelay = retryDelays[attempt];
            const delay =
              baseDelay === undefined ? undefined : transientGatewayRetryDelayMs(baseDelay);
            if (
              delay === undefined ||
              this.stopped ||
              args.signal?.aborted ||
              !(error instanceof LoroStreamsGatewayError) ||
              !isTransientGatewayStatus(error.status) ||
              Date.now() + delay >= startedAtMs + timeoutMs
            )
              throw error;
            await new Promise((resolve) => setTimeout(resolve, delay));
          }
        }
        this.responseDispatcher.markAppendFinished(requestId);
      })();
      const firstSettled = await Promise.race([
        appendPromise.then(() => ({ type: 'append' as const })),
        promise.then(() => ({ type: 'response' as const })),
      ]);
      if (firstSettled.type === 'response') {
        void appendPromise.catch(() => undefined);
        return rawOutcome;
      }
      await promise;
      return rawOutcome;
    } catch (error) {
      const pending = this.responseDispatcher.takePending(requestId);
      if (!pending) return rawOutcome;
      const isMissingRequestStream =
        error instanceof LoroStreamsGatewayError && error.status === 404;
      const message = isMissingRequestStream
        ? 'Machine RPC request stream is missing; the CLI is not accepting RPC requests.'
        : error instanceof Error
          ? error.message
          : String(error);
      return {
        ok: false,
        code: isMissingRequestStream ? 'machine_rpc_unavailable' : 'request_failed',
        error: message,
      };
    } finally {
      args.signal?.removeEventListener('abort', handleAbort);
    }
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.acpAuthorizationCodePublicKeys.clear();
    if (this.ownsResponseDispatcher) {
      this.responseDispatcher.stop();
      return;
    }
    this.responseDispatcher.cancelPendingForOwner(this.pendingOwnerId);
  }

  async requestMachineStatus(options?: {
    timeoutMs?: number;
    /** Only for daemons advertising `machineDiskStatus`; older ones reject it. */
    includeDisk?: boolean;
    includeDaemonUpdate?: boolean;
  }): Promise<MachineStatusResponse | null> {
    return (await this.sendRequest({
      method: 'machine/status',
      timeoutMs: options?.timeoutMs ?? 30_000,
      params: {
        ...(options?.includeDisk ? { includeDisk: true as const } : {}),
        ...(options?.includeDaemonUpdate ? { includeDaemonUpdate: true as const } : {}),
      },
    })) as MachineStatusResponse | null;
  }

  async requestPreviewControl(options?: {
    timeoutMs?: number;
  }): Promise<MachinePreviewControlResponse | null> {
    return (await this.sendRequest({
      method: 'machine/preview-control',
      timeoutMs: options?.timeoutMs ?? 15_000,
      params: {},
    })) as MachinePreviewControlResponse | null;
  }

  async requestAutomationControlHandshake(options?: {
    timeoutMs?: number;
  }): Promise<RemoteAutomationHandshake | null> {
    return (await this.sendRequest({
      method: 'machine/automation-control',
      timeoutMs: options?.timeoutMs ?? 15_000,
      params: {},
    })) as RemoteAutomationHandshake | null;
  }

  async requestSessionAutomationControl(options: {
    sessionId: string;
    ownerSessionId: string;
    requesterUserId: string;
    operation: RemoteAutomationOperation;
    proof: RemoteAutomationProof;
    responseRecipient: RpcSecretRecipient;
    timeoutMs?: number;
  }): Promise<RemoteAutomationRpcResult | null> {
    const { timeoutMs, ownerSessionId, responseRecipient, ...params } = options;
    const result = await this.sendRequest({
      method: 'session/automation-control',
      timeoutMs: timeoutMs ?? 30_000,
      ownerSessionId,
      params: { ...params, responseKey: responseRecipient.publicKey },
    });
    if (!result || ('type' in result && result.type === 'session/automation-control_response'))
      return result as RemoteAutomationRpcResult | null;
    const encrypted = remoteAutomationEncryptedResponseSchema.parse(result);
    const plaintext = await responseRecipient.decrypt(
      encrypted.payload,
      getAutomationResponseSecretContext({
        workspaceId: this.options.workspaceId,
        machineId: this.options.machineId,
        sessionId: params.sessionId,
        requestId: params.proof.requestId,
      }),
      remoteAutomationSecretEnvelopeSchema
    );
    return remoteAutomationRpcResultSchema.parse(JSON.parse(plaintext));
  }

  async requestMachinePing(options: {
    requestId: string;
    timeoutMs?: number;
  }): Promise<MachinePingResponse | null> {
    return (await this.sendRequest({
      method: 'machine/ping',
      timeoutMs: options.timeoutMs ?? 30_000,
      params: {
        requestId: options.requestId,
      },
    })) as MachinePingResponse | null;
  }

  async requestMachineRestart(options: {
    restoreMachineId?: string;
    requesterUserId: string;
    requestToken: string;
    requestId: string;
    timeoutMs?: number;
  }): Promise<MachineRestartResponse | null> {
    return (await this.sendRequest({
      method: 'machine/restart',
      timeoutMs: options.timeoutMs ?? 30_000,
      params: {
        requesterUserId: options.requesterUserId,
        requestToken: options.requestToken,
        requestId: options.requestId,
        ...(options.restoreMachineId ? { restoreMachineId: options.restoreMachineId } : {}),
      },
    })) as MachineRestartResponse | null;
  }

  async requestMachineUpgrade(options: {
    requesterUserId: string;
    requestToken: string;
    requestId: string;
    targetVersion?: string;
    upgrade?: ManagedDaemonUpgradeOptions;
    timeoutMs?: number;
  }): Promise<MachineUpgradeResponse | null> {
    return (await this.sendRequest({
      method: 'machine/upgrade',
      timeoutMs: options.timeoutMs ?? (options.upgrade ? 12 * 60_000 : 30_000),
      params: {
        requesterUserId: options.requesterUserId,
        requestToken: options.requestToken,
        requestId: options.requestId,
        targetVersion: options.targetVersion,
        upgrade: options.upgrade,
      },
    })) as MachineUpgradeResponse | null;
  }

  async requestMachineProviderRateLimitsRefresh(
    configId: AgentConfigId
  ): Promise<MachineProviderRateLimitsRefreshResponse | null> {
    return (await this.sendRequest({
      method: 'machine/provider-rate-limits-refresh',
      params: { configId },
      timeoutMs: PROVIDER_RATE_LIMITS_REFRESH_CLIENT_BACKSTOP_MS,
    })) as MachineProviderRateLimitsRefreshResponse | null;
  }

  private async requestSealedControl<M extends SealedControlRpcMethod>(
    method: M,
    params: SealedControlRpcParams,
    timeoutMs: number
  ): Promise<SealedControlRpcResponseMap[M] | SealedControlRpcFailure | null> {
    return (await this.sendRequest({
      method,
      params,
      timeoutMs,
    })) as SealedControlRpcResponseMap[M] | SealedControlRpcFailure | null;
  }

  async requestMachineSorbetControl(
    params: SealedControlRpcParams,
    timeoutMs = 35_000
  ): Promise<SorbetRemoteControlResponse | SealedControlRpcFailure | null> {
    return await this.requestSealedControl('machine/sorbet-control', params, timeoutMs);
  }

  async requestMachineGitHostControl(
    params: SealedControlRpcParams,
    timeoutMs = 35_000
  ): Promise<MachineGitHostRemoteControlResponse | SealedControlRpcFailure | null> {
    return await this.requestSealedControl('machine/git-host-control', params, timeoutMs);
  }

  async requestMachineBotTriggers(
    params: SealedControlRpcParams,
    timeoutMs = 45_000
  ): Promise<MachineBotTriggersRemoteControlResponse | SealedControlRpcFailure | null> {
    return await this.requestSealedControl('machine/bot-triggers', params, timeoutMs);
  }

  async requestMachineBotRequests(
    params: SealedControlRpcParams,
    timeoutMs = 45_000
  ): Promise<MachineBotRequestsRemoteControlResponse | SealedControlRpcFailure | null> {
    return await this.requestSealedControl('machine/bot-requests', params, timeoutMs);
  }

  /** This route names no requesting device, so both sides bind an empty one. */
  async requestMachineAgentConfig(
    operation: AgentConfigControlOperation
  ): Promise<AgentConfigControlResult> {
    return await requestSealedAgentConfig({
      workspaceId: this.options.workspaceId,
      machineId: this.options.machineId,
      operation,
      send: async (params) => {
        const result = await this.sendRequest({
          method: 'machine/agent-config',
          params,
          timeoutMs: 30_000,
        });
        if (!result) throw new Error('The machine did not answer.');
        return {
          requesterDevice: '',
          response:
            'success' in result && !result.success
              ? { ok: false, error: 'The machine refused this Agent request.' }
              : { ok: true, result },
        };
      },
    });
  }

  async requestMachineAcpCapabilitiesRefresh(options: {
    configId: AgentConfigId;
    force?: boolean;
    /** Only for a daemon that advertised `acpModelOptionsRead`; its params are strict. */
    readModelOptions?: true;
    onProgress?: (message: MachineAcpBinaryProgressMessage) => void;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<MachineAcpCapabilitiesRefreshResponse | null> {
    return (await this.sendRequest({
      method: 'machine/acp-capabilities-refresh',
      timeoutMs: options.timeoutMs ?? 120_000,
      onAcpBinaryProgress: options.onProgress,
      signal: options.signal,
      params: {
        configId: options.configId,
        ...(options.force ? { force: true } : {}),
        ...(options.readModelOptions ? { readModelOptions: true } : {}),
      },
    })) as MachineAcpCapabilitiesRefreshResponse | null;
  }

  async requestMachineAcpAuthenticate(
    options: {
      requestId: string;
      onProgress?: (message: MachineAcpAuthenticationProgressMessage) => void;
      timeoutMs?: number;
    } & (
      | {
          action: 'start';
          configId: AgentConfigId;
          methodId?: string;
        }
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
  ): Promise<MachineAcpAuthenticateResponse | null> {
    const authenticationRequestId =
      options.action === 'start' ? undefined : options.authenticationRequestId;
    let authorizationCodeEnvelope: RpcSecretEnvelopeV2 | undefined;
    let authenticationInputEnvelope: RpcSecretEnvelopeV2 | undefined;
    if (options.action === 'submit-code') {
      if (
        !authenticationRequestId ||
        !options.authorizationCode?.trim() ||
        options.authorizationCode.length > 4096
      ) {
        throw new Error('Submitting an authorization code requires an authentication request.');
      }
      const publicKey = this.acpAuthorizationCodePublicKeys.get(authenticationRequestId);
      if (!publicKey) {
        throw new Error('The target machine did not provide an authorization-code encryption key.');
      }
      authorizationCodeEnvelope = await encryptRpcSecret(
        publicKey,
        options.authorizationCode,
        getMachineAcpAuthorizationCodeSecretContext({
          workspaceId: this.options.workspaceId,
          machineId: this.options.machineId,
          authenticationRequestId,
        })
      );
    }
    if (options.action === 'submit-input') {
      if (
        !authenticationRequestId ||
        !options.interactionId ||
        !options.authenticationInput ||
        options.authenticationInput.length > 65_536
      ) {
        throw new Error('Submitting authentication input requires an active interaction.');
      }
      const publicKey = this.acpAuthorizationCodePublicKeys.get(authenticationRequestId);
      if (!publicKey) {
        throw new Error('The target machine did not provide an authentication-input key.');
      }
      authenticationInputEnvelope = await encryptRpcSecret(
        publicKey,
        options.authenticationInput,
        getMachineAcpAuthenticationInputSecretContext({
          workspaceId: this.options.workspaceId,
          machineId: this.options.machineId,
          authenticationRequestId,
          interactionId: options.interactionId,
        })
      );
    }

    const onProgress = (progress: MachineAcpAuthenticationProgressMessage): void => {
      const inputPublicKey =
        progress.authenticationInputPublicKey ?? progress.authorizationCodePublicKey;
      if (inputPublicKey) {
        this.acpAuthorizationCodePublicKeys.set(progress.requestId, inputPublicKey);
      }
      options.onProgress?.(progress);
    };

    try {
      const params = (() => {
        switch (options.action) {
          case 'start':
            return {
              requestId: options.requestId,
              action: options.action,
              configId: options.configId,
              // Omitted unless the reader picked a method: the daemon schema is
              // strict, so an older Machine rejects the whole start when the
              // field is present at all.
              ...(options.methodId ? { methodId: options.methodId } : {}),
              rpcSecretVersion: 2 as const,
            } as const;
          case 'cancel':
            return {
              requestId: options.requestId,
              action: options.action,
              authenticationRequestId: options.authenticationRequestId,
            } as const;
          case 'submit-code':
            if (!authorizationCodeEnvelope) {
              throw new Error('Authorization-code encryption did not produce an envelope.');
            }
            return {
              requestId: options.requestId,
              action: options.action,
              authenticationRequestId: options.authenticationRequestId,
              authorizationCodeEnvelope,
            } as const;
          case 'submit-input':
            if (!authenticationInputEnvelope) {
              throw new Error('Authentication-input encryption did not produce an envelope.');
            }
            return {
              requestId: options.requestId,
              action: options.action,
              authenticationRequestId: options.authenticationRequestId,
              interactionId: options.interactionId,
              authenticationInputEnvelope,
            } as const;
          default:
            throw new Error('Unsupported ACP authentication action.');
        }
      })();
      return (await this.sendRequest({
        method: 'machine/acp-authenticate',
        timeoutMs: options.timeoutMs ?? 300_000,
        onAcpAuthenticationProgress: onProgress,
        params,
      })) as MachineAcpAuthenticateResponse | null;
    } finally {
      if (options.action === 'start') {
        this.acpAuthorizationCodePublicKeys.delete(options.requestId);
      } else if (options.action === 'cancel') {
        this.acpAuthorizationCodePublicKeys.delete(options.authenticationRequestId);
      }
    }
  }

  async requestMachineAcpBinaryStatus(options: {
    agentType: string;
    includeRuntimeUpdate?: true;
    timeoutMs?: number;
  }): Promise<MachineAcpBinaryStatusResponse | null> {
    return (await this.sendRequest({
      method: 'machine/acp-binary-status',
      timeoutMs: options.timeoutMs ?? 30_000,
      params: {
        agentType: options.agentType,
        ...(options.includeRuntimeUpdate && { includeRuntimeUpdate: true }),
      },
    })) as MachineAcpBinaryStatusResponse | null;
  }

  async requestMachineAcpBinaryInstall(options: {
    agentType: string;
    onProgress?: (message: MachineAcpBinaryProgressMessage) => void;
    timeoutMs?: number;
  }): Promise<MachineAcpBinaryInstallResponse | null> {
    return (await this.sendRequest({
      method: 'machine/acp-binary-install',
      timeoutMs: options.timeoutMs ?? 300_000,
      onAcpBinaryProgress: options.onProgress,
      params: {
        agentType: options.agentType,
      },
    })) as MachineAcpBinaryInstallResponse | null;
  }

  async requestMemoryProvider(
    params: MemoryProviderRequest
  ): Promise<MemoryProviderResponse | null> {
    return (await this.sendRequest({
      method: 'machine/memory',
      timeoutMs: 60_000,
      params,
    })) as MemoryProviderResponse | null;
  }

  async requestMemoryRepo(
    params: MachineMemoryRepoRequest,
    options?: { readonly timeoutMs?: number }
  ): Promise<MachineMemoryRepoResponse | null> {
    return (await this.sendRequest({
      method: 'machine/memory-repo',
      timeoutMs: options?.timeoutMs ?? 60_000,
      params,
    })) as MachineMemoryRepoResponse | null;
  }

  async requestMachinePiExtensions(options: {
    configId?: AgentConfigId;
    timeoutMs: number;
  }): Promise<MachinePiExtensionsResponse | null> {
    return (await this.sendRequest({
      method: 'machine/pi-extensions',
      timeoutMs: options.timeoutMs,
      params: {
        configId: options.configId,
      },
    })) as MachinePiExtensionsResponse | null;
  }

  async requestMachineBugReport(options: {
    description: string;
    reporterUserId: string;
    requestToken: string;
    /** Send only to a machine advertising `bugReportClientLog`; older daemons reject it. */
    clientLog?: BugReportClientLog;
    timeoutMs?: number;
  }): Promise<MachineBugReportResponse | null> {
    return (await this.sendRequest({
      method: 'machine/bug-report',
      timeoutMs: options.timeoutMs ?? 120_000,
      params: {
        description: options.description,
        reporterUserId: options.reporterUserId,
        requestToken: options.requestToken,
        ...(options.clientLog ? { clientLog: options.clientLog } : {}),
      },
    })) as MachineBugReportResponse | null;
  }

  async requestSessionCancel(options: {
    sessionId: SessionId;
    turnId: string;
    subagentTaskId?: string;
    timeoutMs?: number;
    cancelId?: string;
    pauseInbox?: boolean;
  }): Promise<SessionCancelResponse | null> {
    const result = await this.sendRequest({
      method: 'session/cancel',
      timeoutMs: options.timeoutMs ?? 2_000,
      params: {
        sessionId: options.sessionId,
        turnId: options.turnId,
        subagentTaskId: options.subagentTaskId,
        ...(options.cancelId ? { cancelId: options.cancelId } : {}),
        ...(options.pauseInbox === undefined ? {} : { pauseInbox: options.pauseInbox }),
      },
    });
    return result as SessionCancelResponse | null;
  }

  async requestSessionLiveStatus(options: {
    sessionId: string;
    timeoutMs?: number;
    /** Only for daemons advertising `sessionLiveActivity`; older ones reject it. */
    includeActivity?: boolean;
  }): Promise<LoroSessionLiveStatusRpcResponse | null> {
    return (await this.sendRequest({
      method: 'session/live-status',
      timeoutMs: options.timeoutMs ?? 10_000,
      params: {
        sessionId: options.sessionId,
        ...(options.includeActivity ? { includeActivity: true as const } : {}),
      },
    })) as LoroSessionLiveStatusRpcResponse | null;
  }

  /** Only for daemons advertising `sessionInputWithdraw`. */
  async requestSessionWithdrawInput(options: {
    sessionId: string;
    userTurnId: string;
    requesterSessionId: string;
    userId: string;
    timeoutMs?: number;
  }): Promise<SessionWithdrawInputResponse | null> {
    return (await this.sendRequest({
      method: 'session/withdraw-input',
      timeoutMs: options.timeoutMs ?? 10_000,
      params: {
        sessionId: options.sessionId,
        userTurnId: options.userTurnId,
        requesterSessionId: options.requesterSessionId,
        userId: options.userId,
      },
    })) as SessionWithdrawInputResponse | null;
  }

  get sessionSteerTimeoutMs(): number {
    // Signed requests include cloud verification and a 15s adapter verdict.
    return this.options.signSessionControl ? 30_000 : 5_000;
  }

  async requestSessionSteer(options: {
    sessionId: string;
    expectedTurnId: string;
    userTurnId: string;
    userId: string;
    timestamp: string;
    inputConfig: SessionTurnInputConfig;
    timeoutMs?: number;
  }): Promise<SessionSteerResponse | null> {
    return (await this.sendRequest({
      method: 'session/steer',
      timeoutMs: options.timeoutMs ?? this.sessionSteerTimeoutMs,
      params: {
        sessionId: options.sessionId,
        expectedTurnId: options.expectedTurnId,
        userTurnId: options.userTurnId,
        userId: options.userId,
        timestamp: options.timestamp,
        inputConfig: options.inputConfig,
      },
    })) as SessionSteerResponse | null;
  }

  async requestSessionGoal(options: {
    sessionId: string;
    action: SessionGoalAction;
    objective?: string;
    userId: string;
    timeoutMs?: number;
  }): Promise<SessionGoalResponse | null> {
    return (await this.sendRequest({
      method: 'session/goal',
      timeoutMs: options.timeoutMs ?? 10_000,
      params: {
        sessionId: options.sessionId,
        action: options.action,
        ...(options.objective ? { objective: options.objective } : {}),
        userId: options.userId,
      },
    })) as SessionGoalResponse | null;
  }

  async requestSessionTerminate(options: {
    sessionId: string;
    timeoutMs?: number;
  }): Promise<SessionTerminateResponse | null> {
    const result = await this.sendRequest({
      method: 'session/terminate',
      timeoutMs: options.timeoutMs ?? 30_000,
      params: { sessionId: options.sessionId },
    });
    return result as SessionTerminateResponse | null;
  }

  async requestSessionFork(
    options: SessionForkSpec & { timeoutMs?: number }
  ): Promise<SessionForkResponse | null> {
    return (await this.sendRequest({
      method: 'session/fork',
      timeoutMs: options.timeoutMs ?? 120_000,
      params: {
        sourceSessionId: options.sourceSessionId,
        sourceTurnId: options.sourceTurnId,
        targetSessionId: options.targetSessionId,
        requestedByUserId: options.requestedByUserId,
        targetContext: options.targetContext,
        targetPlacement: options.targetPlacement,
      },
    })) as SessionForkResponse | null;
  }

  async requestSessionGenerateTitle(
    options: SessionGenerateTitleSpec & { timeoutMs?: number }
  ): Promise<SessionGenerateTitleResponse | null> {
    return (await this.sendRequest({
      method: 'session/generate-title',
      timeoutMs: options.timeoutMs ?? 60_000,
      params: {
        sessionId: options.sessionId,
        requestedByUserId: options.requestedByUserId,
      },
    })) as SessionGenerateTitleResponse | null;
  }

  async requestSessionEditAndResend(
    options: SessionEditAndResendSpec & { timeoutMs?: number }
  ): Promise<SessionEditAndResendResponse | null> {
    return (await this.sendRequest({
      method: 'session/edit-and-resend',
      timeoutMs: options.timeoutMs ?? 120_000,
      params: {
        sessionId: options.sessionId,
        expectedUserTurnId: options.expectedUserTurnId,
        replacementUserTurnId: options.replacementUserTurnId,
        requestedByUserId: options.requestedByUserId,
        timestamp: options.timestamp,
        inputConfig: options.inputConfig,
      },
    })) as SessionEditAndResendResponse | null;
  }

  /** Plaintext only. The request ID belongs to this RPC, operationId survives a lost reply. */
  async requestSessionQueueOperation(
    params: SessionQueueOperation,
    backend: 'loro' | 'roost',
    timeoutMs = 15_000
  ): Promise<SessionQueueOperationResponse | null> {
    if (this.options.encryptedQuery || params.machineId !== this.options.machineId) return null;
    const operation = SessionQueueOperationSchema.parse(params);
    if (operation.command.action === 'dispatch' && operation.command.historyBackend !== backend)
      return null;
    const result = await this.sendRequest({
      method: 'session/queue-operation',
      timeoutMs,
      params: operation,
    });
    return matchedSessionQueueResponse(result, this.options.workspaceId, backend, operation);
  }

  /**
   * Fast-path push of a user turn to the machine. The short default timeout
   * doubles as the request `expiresAt`, bounding how long a machine restart
   * can replay this dispatch from the request stream. `null` means no ACK
   * arrived in time — the caller falls back to the CRDT dispatch path.
   */
  async requestSessionDispatchTurn(options: {
    sessionId: SessionId;
    userTurnId: string;
    userId: string;
    timestamp: string;
    inputOrigin?: 'human' | 'agent';
    inputConfig: SessionTurnInputConfig;
    timeoutMs?: number;
  }): Promise<SessionDispatchTurnResponse | null> {
    return (await this.sendRequest({
      method: 'session/dispatch-turn',
      timeoutMs: options.timeoutMs ?? 15_000,
      params: {
        sessionId: options.sessionId,
        userTurnId: options.userTurnId,
        userId: options.userId,
        timestamp: options.timestamp,
        inputOrigin: options.inputOrigin,
        inputConfig: options.inputConfig,
      },
    })) as SessionDispatchTurnResponse | null;
  }

  async requestSessionHistoryRead(options: {
    sessionId: SessionId;
    readProof?: string;
    query: SessionHistoryReadQuery;
    ownerSessionId?: string;
    timeoutMs?: number;
  }): Promise<SessionHistoryRpcReadResponse | null> {
    return (await this.sendRequest({
      method: 'session/history-read',
      timeoutMs: options.timeoutMs ?? 30_000,
      ownerSessionId: options.ownerSessionId ?? options.sessionId,
      params: {
        sessionId: options.sessionId,
        query: options.query,
        ...(options.readProof ? { readProof: options.readProof } : {}),
      },
    })) as SessionHistoryRpcReadResponse | null;
  }

  async requestSessionHistorySubscription(options: {
    sessionId: SessionId;
    readProof: string;
    subscription: SessionHistorySubscription;
    ownerSessionId?: string;
    signal?: AbortSignal;
    onPublication?: (publication: SessionHistoryPublication) => void;
  }): Promise<SessionHistorySubscriptionResponse | null> {
    const { sessionId, readProof, subscription, signal, onPublication } = options;
    return (await this.sendRequest({
      method:
        subscription.action === 'open'
          ? 'session/history-subscribe'
          : 'session/history-unsubscribe',
      timeoutMs: subscription.action === 'open' ? SESSION_HISTORY_SUBSCRIPTION_TIMEOUT_MS : 10_000,
      ownerSessionId: options.ownerSessionId ?? sessionId,
      params: { sessionId, readProof, subscription },
      signal,
      onPublication,
    })) as SessionHistorySubscriptionResponse | null;
  }

  async requestSessionHistoryWrite(options: {
    sessionId: SessionId;
    writeProof?: string;
    requestId?: string;
    ownerSessionId?: string;
    operation: SessionHistoryWriteOperation;
    payload: Record<string, unknown>;
    timeoutMs?: number;
  }): Promise<SessionHistoryRpcWriteResponse | null> {
    return (await this.sendRequest({
      method: 'session/history-write',
      requestId: options.requestId,
      timeoutMs: options.timeoutMs ?? 30_000,
      ownerSessionId: options.ownerSessionId ?? options.sessionId,
      params: {
        sessionId: options.sessionId,
        ...(options.writeProof ? { writeProof: options.writeProof } : {}),
        operation: options.operation,
        payload: options.payload,
      },
    })) as SessionHistoryRpcWriteResponse | null;
  }

  async requestCodeCollabOpenText(
    options: CodeCollabV2OpenTextRequest & { ownerSessionId?: string; timeoutMs?: number }
  ): Promise<CodeCollabV2OpenTextOk | CodeCollabV2Error | null> {
    return (await this.sendRequest({
      method: 'code-collab/open-text',
      timeoutMs: options.timeoutMs ?? 30_000,
      ownerSessionId: options.ownerSessionId ?? options.sessionId,
      params: {
        sessionId: options.sessionId,
        path: options.path,
        ...(options.rootId === undefined ? {} : { rootId: options.rootId }),
      },
    })) as CodeCollabV2OpenTextOk | CodeCollabV2Error | null;
  }

  /**
   * File Preview v3. One call covers first read and revalidation, and never
   * activates Code Collab on the machine.
   */
  async requestFileDownloadChunk(
    options: FileDownloadRequest & { ownerSessionId?: string }
  ): Promise<FileDownloadResponse | null> {
    const { ownerSessionId, ...params } = options;
    return (await this.sendRequest({
      method: 'file/download-chunk',
      timeoutMs: 30_000,
      ownerSessionId: ownerSessionId ?? options.sessionId,
      params,
    })) as FileDownloadResponse | null;
  }

  /** One folder of the session's own workspace (capability `sessionDirectoryListing`). */
  async requestSessionDirectoryList(
    options: Omit<SessionDirectoryListRequest, 'v'> & {
      ownerSessionId?: string;
      timeoutMs?: number;
    }
  ): Promise<SessionDirectoryListResponse | null> {
    return (await this.sendRequest({
      method: 'file/list-dir',
      timeoutMs: options.timeoutMs ?? 30_000,
      ownerSessionId: options.ownerSessionId ?? options.sessionId,
      params: {
        v: FILE_PREVIEW_PROTOCOL_VERSION,
        sessionId: options.sessionId,
        path: options.path,
        ...(options.limit === undefined ? {} : { limit: options.limit }),
      },
    })) as SessionDirectoryListResponse | null;
  }

  async requestFilePreview(
    options: Omit<FilePreviewV3Request, 'v'> & { ownerSessionId?: string; timeoutMs?: number }
  ): Promise<FilePreviewV3Response | null> {
    return (await this.sendRequest({
      method: 'file/preview',
      timeoutMs: options.timeoutMs ?? 30_000,
      ownerSessionId: options.ownerSessionId ?? options.sessionId,
      params: {
        v: FILE_PREVIEW_PROTOCOL_VERSION,
        sessionId: options.sessionId,
        path: options.path,
        ...(options.rootId === undefined ? {} : { rootId: options.rootId }),
        ...(options.resolveMarkdownLink ? { resolveMarkdownLink: true } : {}),
        ...(options.knownDigest === undefined ? {} : { knownDigest: options.knownDigest }),
        ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
      },
    })) as FilePreviewV3Response | null;
  }

  async requestCodeCollabRefreshText(
    options: CodeCollabV2RefreshTextRequest & { ownerSessionId?: string; timeoutMs?: number }
  ): Promise<CodeCollabV2RefreshTextResponse | CodeCollabV2Error | null> {
    return (await this.sendRequest({
      method: 'code-collab/refresh-text',
      timeoutMs: options.timeoutMs ?? 30_000,
      ownerSessionId: options.ownerSessionId ?? options.sessionId,
      params: {
        sessionId: options.sessionId,
        path: options.path,
        ...(options.rootId === undefined ? {} : { rootId: options.rootId }),
        digest: options.digest,
      },
    })) as CodeCollabV2RefreshTextResponse | CodeCollabV2Error | null;
  }

  async requestCodeCollabSaveText(
    options: CodeCollabV2SaveTextRequest & { ownerSessionId?: string; timeoutMs?: number }
  ): Promise<CodeCollabV2SaveTextResponse | CodeCollabV2Error | null> {
    return (await this.sendRequest({
      method: 'code-collab/save-text',
      timeoutMs: options.timeoutMs ?? 30_000,
      ownerSessionId: options.ownerSessionId ?? options.sessionId,
      params: {
        sessionId: options.sessionId,
        requestedByUserId: options.requestedByUserId,
        path: options.path,
        ...(options.rootId === undefined ? {} : { rootId: options.rootId }),
        baseDigest: options.baseDigest,
        text: options.text,
        ...(options.format === undefined ? {} : { format: options.format }),
      },
    })) as CodeCollabV2SaveTextResponse | CodeCollabV2Error | null;
  }

  async requestCodeCollabOpenDiffManifest(
    options: CodeCollabOpenDiffManifestRequest & { ownerSessionId?: string; timeoutMs?: number }
  ): Promise<CodeCollabOpenDiffManifestResponse | CodeCollabV2Error | null> {
    const { ownerSessionId, timeoutMs, ...params } = options;
    return (await this.sendRequest({
      method: 'code-collab/open-diff-manifest',
      ownerSessionId: ownerSessionId ?? options.sessionId,
      params,
      timeoutMs: timeoutMs ?? 30_000,
    })) as CodeCollabOpenDiffManifestResponse | CodeCollabV2Error | null;
  }

  async requestCodeCollabReadBlob(
    options: CodeCollabReadBlobRequest & { ownerSessionId?: string; timeoutMs?: number }
  ): Promise<CodeCollabReadBlobResponse | CodeCollabV2Error | null> {
    const { ownerSessionId, timeoutMs, ...params } = options;
    return (await this.sendRequest({
      method: 'code-collab/read-blob',
      ownerSessionId: ownerSessionId ?? options.sessionId,
      params,
      timeoutMs: timeoutMs ?? 30_000,
    })) as CodeCollabReadBlobResponse | CodeCollabV2Error | null;
  }

  async requestCodeCollabOpenCurrentDiff(
    options: CodeCollabV2OpenCurrentDiffRequest & { ownerSessionId?: string; timeoutMs?: number }
  ): Promise<CodeCollabV2OpenCurrentDiffResponse | CodeCollabV2Error | null> {
    return (await this.sendRequest({
      method: 'code-collab/open-current-diff',
      timeoutMs: options.timeoutMs ?? 30_000,
      ownerSessionId: options.ownerSessionId ?? options.sessionId,
      params: {
        sessionId: options.sessionId,
        path: options.path,
        ...(options.rootId === undefined ? {} : { rootId: options.rootId }),
        ...(options.scope === undefined ? {} : { scope: options.scope }),
      },
    })) as CodeCollabV2OpenCurrentDiffResponse | CodeCollabV2Error | null;
  }

  async requestCodeCollabOpenAllChangesDiff(
    options: CodeCollabV2OpenAllChangesDiffRequest & { ownerSessionId?: string; timeoutMs?: number }
  ): Promise<CodeCollabV2OpenAllChangesDiffResponse | CodeCollabV2Error | null> {
    return (await this.sendRequest({
      method: 'code-collab/open-all-changes-diff',
      timeoutMs: options.timeoutMs ?? 30_000,
      ownerSessionId: options.ownerSessionId ?? options.sessionId,
      params: {
        sessionId: options.sessionId,
        ...(options.rootId === undefined ? {} : { rootId: options.rootId }),
        ...(options.focusPath === undefined ? {} : { focusPath: options.focusPath }),
        ...(options.scope === undefined ? {} : { scope: options.scope }),
      },
    })) as CodeCollabV2OpenAllChangesDiffResponse | CodeCollabV2Error | null;
  }

  async requestCodeCollabOpenTurnDiff(
    options: CodeCollabV2OpenTurnDiffRequest & { ownerSessionId?: string; timeoutMs?: number }
  ): Promise<CodeCollabV2OpenTurnDiffResponse | CodeCollabV2Error | null> {
    return (await this.sendRequest({
      method: 'code-collab/open-turn-diff',
      timeoutMs: options.timeoutMs ?? 30_000,
      ownerSessionId: options.ownerSessionId ?? options.sessionId,
      params: {
        sessionId: options.sessionId,
        turnId: options.turnId,
        path: options.path,
        ...(options.rootId === undefined ? {} : { rootId: options.rootId }),
      },
    })) as CodeCollabV2OpenTurnDiffResponse | CodeCollabV2Error | null;
  }

  async requestCodeCollabInitDirectory(
    options: CodeCollabV2InitDirectoryRequest & { ownerSessionId?: string; timeoutMs?: number }
  ): Promise<CodeCollabV2InitDirectoryOk | CodeCollabV2Error | null> {
    return (await this.sendRequest({
      method: 'code-collab/init-directory',
      timeoutMs: options.timeoutMs ?? 30_000,
      ownerSessionId: options.ownerSessionId ?? options.sessionId,
      params: {
        sessionId: options.sessionId,
        path: options.path,
        ...(options.rootId === undefined ? {} : { rootId: options.rootId }),
      },
    })) as CodeCollabV2InitDirectoryOk | CodeCollabV2Error | null;
  }

  async requestCodeCollabSearchFiles(
    options: CodeCollabV2SearchFilesRequest & { ownerSessionId?: string; timeoutMs?: number }
  ): Promise<CodeCollabV2SearchFilesOk | CodeCollabV2Error | null> {
    return (await this.sendRequest({
      method: 'code-collab/search-files',
      timeoutMs: options.timeoutMs ?? 30_000,
      ownerSessionId: options.ownerSessionId ?? options.sessionId,
      params: {
        sessionId: options.sessionId,
        query: options.query,
        ...(options.limit === undefined ? {} : { limit: options.limit }),
        ...(options.rootId === undefined ? {} : { rootId: options.rootId }),
      },
    })) as CodeCollabV2SearchFilesOk | CodeCollabV2Error | null;
  }

  async requestCodeCollabListDir(
    options: CodeCollabV2ListDirRequest & { ownerSessionId?: string; timeoutMs?: number }
  ): Promise<CodeCollabV2ListDirOk | CodeCollabV2Error | null> {
    return (await this.sendRequest({
      method: 'code-collab/list-dir',
      timeoutMs: options.timeoutMs ?? 30_000,
      ownerSessionId: options.ownerSessionId ?? options.sessionId,
      params: {
        sessionId: options.sessionId,
        path: options.path,
        ...(options.limit === undefined ? {} : { limit: options.limit }),
        ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
        ...(options.rootId === undefined ? {} : { rootId: options.rootId }),
      },
    })) as CodeCollabV2ListDirOk | CodeCollabV2Error | null;
  }

  async requestCodeCollabCheckPaths(
    options: CodeCollabV2CheckPathsRequest & { ownerSessionId?: string; timeoutMs?: number }
  ): Promise<CodeCollabV2CheckPathsOk | CodeCollabV2Error | null> {
    return (await this.sendRequest({
      method: 'code-collab/check-paths',
      timeoutMs: options.timeoutMs ?? 30_000,
      ownerSessionId: options.ownerSessionId ?? options.sessionId,
      params: {
        sessionId: options.sessionId,
        paths: options.paths,
        ...(options.rootId === undefined ? {} : { rootId: options.rootId }),
      },
    })) as CodeCollabV2CheckPathsOk | CodeCollabV2Error | null;
  }

  async requestCodeCollabLspDefinition(options: {
    sessionId: string;
    path: string;
    rootId?: string;
    line?: number;
    character?: number;
    ownerSessionId?: string;
    timeoutMs?: number;
  }): Promise<CodeCollabV2LspUnsupported | CodeCollabV2Error | null> {
    return (await this.sendRequest({
      method: 'code-collab/lsp-definition',
      timeoutMs: options.timeoutMs ?? 30_000,
      ownerSessionId: options.ownerSessionId ?? options.sessionId,
      params: {
        sessionId: options.sessionId,
        path: options.path,
        ...(options.rootId === undefined ? {} : { rootId: options.rootId }),
        ...(options.line === undefined ? {} : { line: options.line }),
        ...(options.character === undefined ? {} : { character: options.character }),
      },
    })) as CodeCollabV2LspUnsupported | CodeCollabV2Error | null;
  }

  async requestCodeCollabLspReferences(options: {
    sessionId: string;
    path: string;
    rootId?: string;
    line?: number;
    character?: number;
    ownerSessionId?: string;
    timeoutMs?: number;
  }): Promise<CodeCollabV2LspUnsupported | CodeCollabV2Error | null> {
    return (await this.sendRequest({
      method: 'code-collab/lsp-references',
      timeoutMs: options.timeoutMs ?? 30_000,
      ownerSessionId: options.ownerSessionId ?? options.sessionId,
      params: {
        sessionId: options.sessionId,
        path: options.path,
        ...(options.rootId === undefined ? {} : { rootId: options.rootId }),
        ...(options.line === undefined ? {} : { line: options.line }),
        ...(options.character === undefined ? {} : { character: options.character }),
      },
    })) as CodeCollabV2LspUnsupported | CodeCollabV2Error | null;
  }

  async requestCodeCollabV3Query(options: {
    readonly params: CodeCollabV3QueryRequest;
    readonly ownerSessionId?: string;
    readonly signProof: CodeCollabV3StreamsProofSigner;
    readonly timeoutMs?: number;
  }): Promise<CodeCollabV3QueryResponse | null> {
    const parsedParams = CodeCollabV3QueryRequestSchema.safeParse(options.params);
    if (!parsedParams.success) {
      return { status: 'error', code: 'invalid_request' };
    }
    return (await this.sendRequest({
      method: 'code-collab/v3-query',
      timeoutMs: options.timeoutMs ?? 30_000,
      ownerSessionId: options.ownerSessionId ?? parsedParams.data.sessionId,
      sessionId: parsedParams.data.sessionId,
      signProof: options.signProof,
      params: parsedParams.data,
    })) as CodeCollabV3QueryResponse | null;
  }

  async requestCodeCollabV3Read(options: {
    readonly params: CodeCollabV3ReadRequest;
    readonly ownerSessionId?: string;
    readonly signProof: CodeCollabV3StreamsProofSigner;
    readonly timeoutMs?: number;
  }): Promise<CodeCollabV3ReadResponse | null> {
    if ('responseFormat' in (options.params as Record<string, unknown>)) {
      return { status: 'error', code: 'invalid_request' };
    }
    const parsedParams = CodeCollabV3ReadRequestSchema.safeParse(options.params);
    if (!parsedParams.success) {
      return { status: 'error', code: 'invalid_request' };
    }
    return (await this.sendRequest({
      method: 'code-collab/v3-read',
      timeoutMs: options.timeoutMs ?? 30_000,
      ownerSessionId: options.ownerSessionId ?? parsedParams.data.sessionId,
      sessionId: parsedParams.data.sessionId,
      signProof: options.signProof,
      params: parsedParams.data,
    })) as CodeCollabV3ReadResponse | null;
  }

  async requestCodeCollabV3Diff(options: {
    readonly params: CodeCollabV3DiffRequest;
    readonly ownerSessionId?: string;
    readonly signProof: CodeCollabV3StreamsProofSigner;
    readonly timeoutMs?: number;
  }): Promise<CodeCollabV3DiffResponse | null> {
    if ('responseFormat' in (options.params as Record<string, unknown>)) {
      return { status: 'error', code: 'invalid_request' };
    }
    const parsedParams = CodeCollabV3DiffRequestSchema.safeParse(options.params);
    if (!parsedParams.success) {
      return { status: 'error', code: 'invalid_request' };
    }
    return (await this.sendRequest({
      method: 'code-collab/v3-diff',
      timeoutMs: options.timeoutMs ?? 30_000,
      ownerSessionId: options.ownerSessionId ?? parsedParams.data.sessionId,
      sessionId: parsedParams.data.sessionId,
      signProof: options.signProof,
      params: parsedParams.data,
    })) as CodeCollabV3DiffResponse | null;
  }

  async requestCodeCollabV3DiffRead(options: {
    readonly params: CodeCollabV3DiffReadRequest;
    readonly ownerSessionId?: string;
    readonly signProof: CodeCollabV3StreamsProofSigner;
    readonly timeoutMs?: number;
  }): Promise<CodeCollabV3DiffReadResponse | null> {
    if ('responseFormat' in (options.params as Record<string, unknown>)) {
      return { status: 'error', code: 'invalid_request' };
    }
    const parsedParams = CodeCollabV3DiffReadRequestSchema.safeParse(options.params);
    if (!parsedParams.success) {
      return { status: 'error', code: 'invalid_request' };
    }
    return (await this.sendRequest({
      method: 'code-collab/v3-diff-read',
      timeoutMs: options.timeoutMs ?? 30_000,
      ownerSessionId: options.ownerSessionId ?? parsedParams.data.sessionId,
      sessionId: parsedParams.data.sessionId,
      signProof: options.signProof,
      params: parsedParams.data,
    })) as CodeCollabV3DiffReadResponse | null;
  }

  async requestCodeCollabV3Remote(options: {
    readonly isRevoked?: () => boolean;
    readonly method: CodeCollabV3RemoteMethod;
    readonly params: Record<string, unknown>;
    readonly ownerSessionId?: string;
    readonly signProof: CodeCollabV3StreamsProofSigner;
    readonly timeoutMs?: number;
  }): Promise<unknown> {
    if (!isCodeCollabV3RemoteMethod(options.method)) {
      return { status: 'error', code: 'invalid_request' } satisfies CodeCollabV3ErrorResponse;
    }
    if ('deltaFrom' in options.params || 'responseFormat' in options.params) {
      return { status: 'error', code: 'invalid_request' } satisfies CodeCollabV3ErrorResponse;
    }
    const parsedRouting = CodeCollabV3CommonRoutingFieldsSchema.safeParse(options.params);
    if (!parsedRouting.success) {
      return { status: 'error', code: 'invalid_request' } satisfies CodeCollabV3ErrorResponse;
    }
    if (options.method === 'code-collab/v3-query') {
      return await this.requestCodeCollabV3Query({
        params: options.params as CodeCollabV3QueryRequest,
        ownerSessionId: options.ownerSessionId,
        signProof: options.signProof,
        timeoutMs: options.timeoutMs,
      });
    }
    if (options.method === 'code-collab/v3-read') {
      return await this.requestCodeCollabV3Read({
        params: options.params as CodeCollabV3ReadRequest,
        ownerSessionId: options.ownerSessionId,
        signProof: options.signProof,
        timeoutMs: options.timeoutMs,
      });
    }
    if (options.method === 'code-collab/v3-diff') {
      return await this.requestCodeCollabV3Diff({
        params: options.params as CodeCollabV3DiffRequest,
        ownerSessionId: options.ownerSessionId,
        signProof: options.signProof,
        timeoutMs: options.timeoutMs,
      });
    }
    if (options.method === 'code-collab/v3-diff-read') {
      return await this.requestCodeCollabV3DiffRead({
        params: options.params as CodeCollabV3DiffReadRequest,
        ownerSessionId: options.ownerSessionId,
        signProof: options.signProof,
        timeoutMs: options.timeoutMs,
      });
    }
    const save = CodeCollabV3SaveRequestSchema.safeParse(options.params);
    if (
      !save.success ||
      measureCodeCollabV3MessageBytes(save.data) > CODE_COLLAB_V3_MAX_MESSAGE_BYTES
    )
      return { status: 'error', code: 'invalid_request' };
    if (options.isRevoked?.()) return { status: 'error', code: 'permission_denied' };
    return await this.sendRequest({
      method: options.method,
      timeoutMs: options.timeoutMs ?? 30_000,
      ownerSessionId: options.ownerSessionId ?? parsedRouting.data.sessionId,
      sessionId: parsedRouting.data.sessionId,
      signProof: options.signProof,
      params: save.data,
      isRevoked: options.isRevoked,
    });
  }

  async requestSessionPreviewCreate(options: {
    sessionId: string;
    requestedByUserId: string;
    proof?: PreviewControlProof;
    target: PreviewTarget;
    approval: PreviewTargetApproval;
    restart?: boolean;
    timeoutMs?: number;
  }): Promise<SessionPreviewCreateResponse | null> {
    return (await this.sendRequest({
      method: 'session/preview-create',
      timeoutMs: options.timeoutMs ?? DEFAULT_PREVIEW_CREATE_TIMEOUT_MS,
      params: {
        sessionId: options.sessionId,
        requestedByUserId: options.requestedByUserId,
        ...(options.proof ? { proof: options.proof } : {}),
        target: options.target,
        approval: options.approval,
        ...(options.restart === undefined ? {} : { restart: options.restart }),
      },
    })) as SessionPreviewCreateResponse | null;
  }

  async requestIosSimulatorControl(
    options: IosSimulatorRequest & {
      proof: PreviewControlProof;
      responseRecipient: RpcSecretRecipient;
      timeoutMs?: number;
    }
  ): Promise<IosSimulatorResponse | null> {
    const { timeoutMs, responseRecipient, ...params } = options;
    const result = (await this.sendRequest({
      method: 'ios-simulator/control',
      timeoutMs: timeoutMs ?? 15_000,
      params: { ...params, responseKey: responseRecipient.publicKey },
    })) as IosSimulatorRemoteResponse | null;
    if (!result?.preview) return result;
    const { viewerUrlEnvelope, ...preview } = result.preview;
    const viewerUrl = viewerUrlEnvelope
      ? await responseRecipient.decrypt(
          viewerUrlEnvelope,
          getIosSimulatorViewerSecretContext({
            ...this.options,
            sessionId: params.sessionId,
            requestId: params.proof.requestId,
          })
        )
      : undefined;
    return IosSimulatorResponseSchema.parse({ ...result, preview: { ...preview, viewerUrl } });
  }

  async requestAndroidEmulatorControl(
    options: AndroidEmulatorRequest & {
      proof: PreviewControlProof;
      responseRecipient: RpcSecretRecipient;
      timeoutMs?: number;
    }
  ): Promise<AndroidEmulatorResponse | null> {
    const { timeoutMs, responseRecipient, ...params } = options;
    const result = (await this.sendRequest({
      method: 'android-emulator/control',
      timeoutMs: timeoutMs ?? 15_000,
      params: { ...params, responseKey: responseRecipient.publicKey },
    })) as AndroidEmulatorRemoteResponse | null;
    if (!result?.preview) return result;
    const { viewerUrlEnvelope, ...preview } = result.preview;
    const viewerUrl = viewerUrlEnvelope
      ? await responseRecipient.decrypt(
          viewerUrlEnvelope,
          getAndroidEmulatorViewerSecretContext({
            ...this.options,
            sessionId: params.sessionId,
            requestId: params.proof.requestId,
          })
        )
      : undefined;
    return AndroidEmulatorResponseSchema.parse({ ...result, preview: { ...preview, viewerUrl } });
  }

  async requestSessionPreviewStatus(options: {
    sessionId: string;
    requestedByUserId: string;
    proof?: PreviewControlProof;
    renewEndpointId?: string;
    timeoutMs?: number;
  }): Promise<SessionPreviewStatusResponse | null> {
    return (await this.sendRequest({
      method: 'session/preview-status',
      timeoutMs: options.timeoutMs ?? 15_000,
      params: {
        sessionId: options.sessionId,
        requestedByUserId: options.requestedByUserId,
        ...(options.proof ? { proof: options.proof } : {}),
        ...(options.renewEndpointId === undefined
          ? {}
          : { renewEndpointId: options.renewEndpointId }),
      },
    })) as SessionPreviewStatusResponse | null;
  }

  async requestSessionPreviewRevoke(options: {
    sessionId: string;
    requestedByUserId: string;
    proof?: PreviewControlProof;
    reason?: string;
    stopProcess?: boolean;
    timeoutMs?: number;
  }): Promise<SessionPreviewRevokeResponse | null> {
    return (await this.sendRequest({
      method: 'session/preview-revoke',
      timeoutMs: options.timeoutMs ?? 30_000,
      params: {
        sessionId: options.sessionId,
        requestedByUserId: options.requestedByUserId,
        ...(options.proof ? { proof: options.proof } : {}),
        ...(options.reason === undefined ? {} : { reason: options.reason }),
        ...(options.stopProcess ? { stopProcess: true } : {}),
      },
    })) as SessionPreviewRevokeResponse | null;
  }

  async requestProjectProbeLocalMember(options: {
    localProjectId: LocalProjectId;
    requestedByUserId: string;
    timeoutMs?: number;
  }): Promise<ProjectProbeLocalMemberResult | null> {
    return (await this.sendRequest({
      method: 'project/probe-local-member',
      timeoutMs: options.timeoutMs ?? 30_000,
      params: {
        localProjectId: options.localProjectId,
        requestedByUserId: options.requestedByUserId,
      },
    })) as ProjectProbeLocalMemberResult | null;
  }

  async requestLocalProjectGitState(options: {
    localProjectId: LocalProjectId;
    requestedByUserId: string;
    timeoutMs?: number;
  }): Promise<LocalProjectGitStateRpcResponse | null> {
    return (await this.sendRequest({
      method: 'local-project/git-state',
      timeoutMs: options.timeoutMs ?? 30_000,
      params: {
        localProjectId: options.localProjectId,
        requestedByUserId: options.requestedByUserId,
      },
    })) as LocalProjectGitStateRpcResponse | null;
  }

  async requestLocalProjectBranches(options: {
    localProjectId: LocalProjectId;
    requestedByUserId: string;
    query?: string;
    limit?: number;
    cursor?: string;
    timeoutMs?: number;
  }): Promise<LocalProjectListBranchesRpcResponse | null> {
    const trimmedQuery = options.query?.trim();
    const trimmedCursor = options.cursor?.trim();
    return (await this.sendRequest({
      method: 'local-project/list-branches',
      timeoutMs: options.timeoutMs ?? 30_000,
      params: {
        localProjectId: options.localProjectId,
        requestedByUserId: options.requestedByUserId,
        ...(trimmedQuery ? { query: trimmedQuery } : {}),
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
        ...(trimmedCursor ? { cursor: trimmedCursor } : {}),
      },
    })) as LocalProjectListBranchesRpcResponse | null;
  }

  async requestLocalProjectControl(options: {
    request: LocalProjectControlRequest;
    timeoutMs?: number;
  }): Promise<LocalProjectControlResponse | null> {
    return (await this.sendRequest({
      method: 'local-project/control',
      timeoutMs: options.timeoutMs ?? 120_000,
      params: {
        request: options.request,
      },
    })) as LocalProjectControlResponse | null;
  }

  private async appendMachineAcpCapabilitiesRefreshCancel(requestId: string): Promise<void> {
    const now = Math.round(this.options.now?.() ?? Date.now());
    const request: LoroStreamsRpcRequest = {
      jsonrpc: JSON_RPC_VERSION,
      id: crypto.randomUUID(),
      method: 'machine/acp-capabilities-refresh-cancel',
      rpcVersion: this.options.rpcVersion ?? LORO_STREAMS_RPC_VERSION,
      machineId: this.options.machineId,
      workspaceId: this.options.workspaceId,
      replyTo: this.responseDispatcher.getResponseStreamId(),
      sentAt: now,
      expiresAt: now + 30_000,
      params: { requestId },
    };
    if (!this.options.streamClient) throw new Error('RPC transport unavailable');
    await this.options.streamClient.appendJson(this.requestStreamId, request);
  }

  private async sendRequest(
    args:
      | {
          method: 'machine/status';
          timeoutMs: number;
          params: { includeDisk?: true; includeDaemonUpdate?: true };
        }
      | {
          method: 'machine/preview-control' | 'machine/automation-control';
          timeoutMs: number;
          params: {};
        }
      | {
          method: 'machine/ping';
          timeoutMs: number;
          params: {
            requestId: string;
          };
        }
      | {
          method: 'machine/restart';
          timeoutMs: number;
          params: {
            requesterUserId: string;
            requestToken: string;
            requestId: string;
          };
        }
      | {
          method: 'machine/upgrade';
          timeoutMs: number;
          params: {
            requesterUserId: string;
            requestToken: string;
            requestId: string;
            targetVersion?: string;
            upgrade?: ManagedDaemonUpgradeOptions;
          };
        }
      | {
          method: 'machine/provider-rate-limits-refresh';
          timeoutMs: number;
          params: { configId: AgentConfigId };
        }
      | {
          method: 'machine/acp-capabilities-refresh';
          timeoutMs: number;
          onAcpBinaryProgress?: (message: MachineAcpBinaryProgressMessage) => void;
          signal?: AbortSignal;
          params: {
            configId: AgentConfigId;
          };
        }
      | {
          method: 'machine/acp-authenticate';
          timeoutMs: number;
          onAcpAuthenticationProgress?: (message: MachineAcpAuthenticationProgressMessage) => void;
          params:
            | { requestId: string; action: 'start'; configId: AgentConfigId }
            | { requestId: string; action: 'cancel'; authenticationRequestId: string }
            | {
                requestId: string;
                action: 'submit-code';
                authenticationRequestId: string;
                authorizationCodeEnvelope: RpcSecretEnvelopeV2;
              }
            | {
                requestId: string;
                action: 'submit-input';
                authenticationRequestId: string;
                interactionId: string;
                authenticationInputEnvelope: RpcSecretEnvelopeV2;
              };
        }
      | {
          method: SealedControlRpcMethod;
          timeoutMs: number;
          params: SealedControlRpcParams;
        }
      | {
          method: 'machine/agent-config';
          timeoutMs: number;
          params: AgentConfigExchangeParams;
        }
      | {
          method: 'machine/acp-binary-status';
          timeoutMs: number;
          params: {
            agentType: string;
            includeRuntimeUpdate?: true;
          };
        }
      | {
          method: 'machine/acp-binary-install';
          timeoutMs: number;
          onAcpBinaryProgress?: (message: MachineAcpBinaryProgressMessage) => void;
          params: {
            agentType: string;
          };
        }
      | { method: 'machine/memory'; timeoutMs: number; params: MemoryProviderRequest }
      | { method: 'machine/memory-repo'; timeoutMs: number; params: MachineMemoryRepoRequest }
      | {
          method: 'machine/pi-extensions';
          timeoutMs: number;
          params: {
            configId?: AgentConfigId;
          };
        }
      | {
          method: 'machine/bug-report';
          timeoutMs: number;
          params: {
            description: string;
            reporterUserId: string;
            requestToken: string;
            clientLog?: BugReportClientLog;
          };
        }
      | {
          method: 'session/cancel';
          timeoutMs: number;
          params: {
            sessionId: SessionId;
            turnId: string;
            subagentTaskId?: string;
          };
        }
      | {
          method: 'session/live-status';
          timeoutMs: number;
          params: {
            sessionId: string;
          };
        }
      | {
          method: 'session/withdraw-input';
          timeoutMs: number;
          params: {
            sessionId: string;
            userTurnId: string;
            requesterSessionId: string;
            userId: string;
          };
        }
      | {
          method: 'session/steer';
          timeoutMs: number;
          params: {
            sessionId: string;
            expectedTurnId: string;
            userTurnId: string;
            userId: string;
            timestamp: string;
            inputConfig: SessionTurnInputConfig;
          };
        }
      | {
          method: 'session/goal';
          timeoutMs: number;
          params: {
            sessionId: string;
            action: SessionGoalAction;
            objective?: string;
            userId: string;
          };
        }
      | {
          method: 'session/terminate';
          timeoutMs: number;
          params: {
            sessionId: string;
          };
        }
      | {
          method: 'session/fork';
          timeoutMs: number;
          params: SessionForkSpec;
        }
      | {
          method: 'session/generate-title';
          timeoutMs: number;
          params: SessionGenerateTitleSpec;
        }
      | {
          method: 'session/edit-and-resend';
          timeoutMs: number;
          params: SessionEditAndResendSpec;
        }
      | {
          method: 'session/queue-operation';
          timeoutMs: number;
          params: SessionQueueOperation;
        }
      | {
          method: 'session/dispatch-turn';
          timeoutMs: number;
          params: {
            sessionId: SessionId;
            userTurnId: string;
            userId: string;
            timestamp: string;
            inputOrigin?: 'human' | 'agent';
            inputConfig: SessionTurnInputConfig;
          };
        }
      | {
          method: 'session/history-read';
          timeoutMs: number;
          ownerSessionId: string;
          params: { sessionId: SessionId; readProof?: string; query: SessionHistoryReadQuery };
        }
      | {
          method: 'session/history-subscribe' | 'session/history-unsubscribe';
          timeoutMs: number;
          ownerSessionId: string;
          params: {
            sessionId: SessionId;
            readProof: string;
            subscription: SessionHistorySubscription;
          };
          signal?: AbortSignal;
          onPublication?: (publication: SessionHistoryPublication) => void;
        }
      | {
          method: 'session/history-write';
          requestId?: string;
          timeoutMs: number;
          ownerSessionId: string;
          params: {
            sessionId: SessionId;
            operation: SessionHistoryWriteOperation;
            payload: Record<string, unknown>;
          };
        }
      | {
          method: 'code-collab/open-text';
          timeoutMs: number;
          ownerSessionId: string;
          params: CodeCollabV2OpenTextRequest;
        }
      | {
          method: 'code-collab/refresh-text';
          timeoutMs: number;
          ownerSessionId: string;
          params: CodeCollabV2RefreshTextRequest;
        }
      | {
          method: 'code-collab/save-text';
          timeoutMs: number;
          ownerSessionId: string;
          params: CodeCollabV2SaveTextRequest;
        }
      | {
          method: 'code-collab/open-diff-manifest';
          params: CodeCollabOpenDiffManifestRequest;
          ownerSessionId: string;
          timeoutMs: number;
        }
      | {
          method: 'code-collab/read-blob';
          params: CodeCollabReadBlobRequest;
          ownerSessionId: string;
          timeoutMs: number;
        }
      | {
          method: 'code-collab/open-current-diff';
          timeoutMs: number;
          ownerSessionId: string;
          params: CodeCollabV2OpenCurrentDiffRequest;
        }
      | {
          method: 'code-collab/open-all-changes-diff';
          timeoutMs: number;
          ownerSessionId: string;
          params: CodeCollabV2OpenAllChangesDiffRequest;
        }
      | {
          method: 'code-collab/open-turn-diff';
          timeoutMs: number;
          ownerSessionId: string;
          params: CodeCollabV2OpenTurnDiffRequest;
        }
      | {
          method: 'code-collab/init-directory';
          timeoutMs: number;
          ownerSessionId: string;
          params: CodeCollabV2InitDirectoryRequest;
        }
      | {
          method: 'code-collab/search-files';
          timeoutMs: number;
          ownerSessionId: string;
          params: CodeCollabV2SearchFilesRequest;
        }
      | {
          method: 'code-collab/list-dir';
          timeoutMs: number;
          ownerSessionId: string;
          params: CodeCollabV2ListDirRequest;
        }
      | {
          method: 'code-collab/check-paths';
          timeoutMs: number;
          ownerSessionId: string;
          params: CodeCollabV2CheckPathsRequest;
        }
      | {
          method: 'code-collab/lsp-definition' | 'code-collab/lsp-references';
          timeoutMs: number;
          ownerSessionId: string;
          params: {
            sessionId: string;
            path: string;
            rootId?: string;
            line?: number;
            character?: number;
          };
        }
      | {
          method: 'file/download-chunk';
          timeoutMs: number;
          ownerSessionId: string;
          params: FileDownloadRequest;
        }
      | {
          method: 'file/preview';
          timeoutMs: number;
          ownerSessionId: string;
          params: FilePreviewV3Request;
        }
      | {
          method: 'file/list-dir';
          timeoutMs: number;
          ownerSessionId: string;
          params: SessionDirectoryListRequest;
        }
      | {
          method: 'session/automation-control';
          timeoutMs: number;
          ownerSessionId: string;
          params: {
            sessionId: string;
            requesterUserId: string;
            operation: RemoteAutomationOperation;
            proof: RemoteAutomationProof;
            responseKey: import('@lody/shared').RpcSecretPublicKeyV2;
          };
        }
      | {
          method: 'session/preview-create';
          timeoutMs: number;
          params: {
            proof?: PreviewControlProof;
            sessionId: string;
            requestedByUserId: string;
            target: PreviewTarget;
            approval: PreviewTargetApproval;
            restart?: boolean;
          };
        }
      | {
          method: 'ios-simulator/control';
          timeoutMs: number;
          params: IosSimulatorRequest & {
            proof: PreviewControlProof;
            responseKey: RpcSecretPublicKeyV2;
          };
        }
      | {
          method: 'android-emulator/control';
          timeoutMs: number;
          params: AndroidEmulatorRequest & {
            proof: PreviewControlProof;
            responseKey: RpcSecretPublicKeyV2;
          };
        }
      | {
          method: 'session/preview-status';
          timeoutMs: number;
          params: {
            proof?: PreviewControlProof;
            sessionId: string;
            requestedByUserId: string;
            renewEndpointId?: string;
          };
        }
      | {
          method: 'session/preview-revoke';
          timeoutMs: number;
          params: {
            proof?: PreviewControlProof;
            sessionId: string;
            requestedByUserId: string;
            reason?: string;
            stopProcess?: boolean;
          };
        }
      | {
          method: 'local-project/git-state' | 'project/probe-local-member';
          timeoutMs: number;
          params: {
            localProjectId: LocalProjectId;
            requestedByUserId: string;
          };
        }
      | {
          method: 'local-project/list-branches';
          timeoutMs: number;
          params: {
            localProjectId: LocalProjectId;
            requestedByUserId: string;
            query?: string;
            limit?: number;
            cursor?: string;
          };
        }
      | {
          method: 'code-collab/v3-query';
          timeoutMs: number;
          ownerSessionId: string;
          sessionId: string;
          signProof: CodeCollabV3StreamsProofSigner;
          params: CodeCollabV3QueryRequest;
        }
      | {
          method: 'code-collab/v3-diff';
          timeoutMs: number;
          ownerSessionId: string;
          sessionId: string;
          signProof: CodeCollabV3StreamsProofSigner;
          params: CodeCollabV3DiffRequest;
        }
      | {
          method: 'code-collab/v3-save';
          timeoutMs: number;
          ownerSessionId: string;
          sessionId: string;
          signProof: CodeCollabV3StreamsProofSigner;
          params: CodeCollabV3SaveRequest;
          isRevoked?: () => boolean;
        }
      | {
          method: 'code-collab/v3-read' | 'code-collab/v3-diff-read';
          timeoutMs: number;
          ownerSessionId: string;
          sessionId: string;
          signProof: CodeCollabV3StreamsProofSigner;
          params: Record<string, unknown>;
        }
      | {
          method: 'local-project/control';
          timeoutMs: number;
          params: {
            request: LocalProjectControlRequest;
          };
        }
  ): Promise<LoroMachineRpcResult | null> {
    if (this.stopped) return null;
    if (
      this.options.encryptedQuery &&
      !isE2eeReadQuery(args.method, args.params) &&
      !isE2eeRemoteControlMethod(args.method)
    )
      throw new Error('e2ee_rpc_unavailable');
    await this.start();
    if (this.stopped) return null;

    const abortSignal =
      args.method === 'machine/acp-capabilities-refresh' ||
      args.method === 'session/history-subscribe'
        ? args.signal
        : undefined;
    const cancellable =
      args.method === 'machine/acp-capabilities-refresh' ||
      args.method === 'session/history-subscribe';
    if (abortSignal?.aborted) return null;

    const requestId =
      args.method === 'session/history-write'
        ? (args.requestId ?? crypto.randomUUID())
        : crypto.randomUUID();
    const timeoutMs = Math.max(0, args.timeoutMs);
    const now = Math.round(this.options.now?.() ?? Date.now());
    const startedAtMs = Date.now();
    const traceContext = this.machineRpcTraceContext(args, requestId, startedAtMs);
    const codeCollabOwnerSessionId =
      args.method === 'code-collab/open-text' ||
      args.method === 'code-collab/refresh-text' ||
      args.method === 'code-collab/save-text' ||
      args.method === 'code-collab/open-diff-manifest' ||
      args.method === 'code-collab/read-blob' ||
      args.method === 'code-collab/open-current-diff' ||
      args.method === 'code-collab/open-all-changes-diff' ||
      args.method === 'code-collab/open-turn-diff' ||
      args.method === 'code-collab/init-directory' ||
      args.method === 'code-collab/search-files' ||
      args.method === 'code-collab/list-dir' ||
      args.method === 'code-collab/check-paths' ||
      args.method === 'code-collab/lsp-definition' ||
      args.method === 'code-collab/lsp-references' ||
      args.method === 'code-collab/v3-query' ||
      args.method === 'code-collab/v3-read' ||
      args.method === 'code-collab/v3-diff' ||
      args.method === 'code-collab/v3-diff-read' ||
      args.method === 'code-collab/v3-save' ||
      args.method === 'file/preview' ||
      args.method === 'file/download-chunk' ||
      args.method === 'file/list-dir' ||
      args.method === 'session/history-read' ||
      args.method === 'session/history-subscribe' ||
      args.method === 'session/history-unsubscribe' ||
      args.method === 'session/automation-control' ||
      args.method === 'session/history-write'
        ? args.ownerSessionId
        : undefined;
    this.options.trace?.('machine rpc transport request start', traceContext);
    const v3Reply: V3PendingReply | undefined = isCodeCollabV3RemoteMethod(args.method)
      ? {}
      : undefined;
    const promise = this.responseDispatcher.registerPending(requestId, {
      v3Reply,
      ownerId: this.pendingOwnerId,
      machineId: this.options.machineId,
      method: args.method,
      timeoutMs,
      refreshContext:
        args.method === 'machine/acp-capabilities-refresh'
          ? {
              configId: args.params.configId,
              cliType: 'builtin',
              agentType: 'unknown',
            }
          : undefined,
      pingContext:
        args.method === 'machine/ping' ? { requestId: args.params.requestId } : undefined,
      lifecycleContext:
        args.method === 'machine/upgrade'
          ? { requestId: args.params.requestId, targetVersion: args.params.targetVersion }
          : args.method === 'machine/restart'
            ? { requestId: args.params.requestId }
            : undefined,
      binaryContext:
        args.method === 'machine/acp-authenticate'
          ? { agentType: 'unknown', requestId: args.params.requestId }
          : args.method === 'machine/acp-binary-status' ||
              args.method === 'machine/acp-binary-install'
            ? { agentType: args.params.agentType }
            : undefined,
      cancelContext:
        args.method === 'session/cancel' ||
        args.method === 'session/live-status' ||
        args.method === 'session/withdraw-input' ||
        args.method === 'session/terminate' ||
        args.method === 'session/generate-title'
          ? { sessionId: args.params.sessionId }
          : undefined,
      forkContext:
        args.method === 'session/fork'
          ? {
              sourceSessionId: args.params.sourceSessionId,
              targetSessionId: args.params.targetSessionId,
            }
          : undefined,
      editAndResendContext:
        args.method === 'session/edit-and-resend'
          ? {
              sessionId: args.params.sessionId,
              replacementUserTurnId: args.params.replacementUserTurnId,
            }
          : undefined,
      steerContext:
        args.method === 'session/steer'
          ? { sessionId: args.params.sessionId, userTurnId: args.params.userTurnId }
          : undefined,
      goalContext:
        args.method === 'session/goal'
          ? { sessionId: args.params.sessionId, action: args.params.action }
          : undefined,
      dispatchContext:
        args.method === 'session/dispatch-turn'
          ? { sessionId: args.params.sessionId, userTurnId: args.params.userTurnId }
          : undefined,
      previewContext:
        args.method === 'session/preview-create' ||
        args.method === 'session/preview-revoke' ||
        args.method === 'session/automation-control' ||
        args.method === 'session/preview-status' ||
        args.method === 'ios-simulator/control' ||
        args.method === 'android-emulator/control'
          ? { sessionId: args.params.sessionId }
          : undefined,
      localProjectContext:
        args.method === 'local-project/git-state' || args.method === 'local-project/list-branches'
          ? { workspaceId: this.options.workspaceId, localProjectId: args.params.localProjectId }
          : args.method === 'local-project/control'
            ? { type: args.params.request.type }
            : undefined,
      historyContext:
        args.method === 'session/history-read' || args.method === 'session/history-write'
          ? {
              sessionId: args.params.sessionId,
              ...(args.method === 'session/history-write'
                ? { operation: args.params.operation }
                : {}),
            }
          : undefined,
      codeCollabOwnerSessionId,
      codeCollabV3Context:
        args.method === 'code-collab/v3-query'
          ? { queryRequest: args.params }
          : args.method === 'code-collab/v3-read'
            ? { readRequest: args.params as CodeCollabV3ReadRequest }
            : args.method === 'code-collab/v3-diff'
              ? { diffRequest: args.params }
              : args.method === 'code-collab/v3-diff-read'
                ? { diffReadRequest: args.params as CodeCollabV3DiffReadRequest }
                : args.method === 'code-collab/v3-save'
                  ? { saveRequest: args.params }
                  : undefined,
      historySubscription:
        args.method === 'session/history-subscribe' || args.method === 'session/history-unsubscribe'
          ? {
              sessionId: args.params.sessionId,
              id: args.params.subscription.id,
              onPublication: args.onPublication,
            }
          : undefined,
      onAcpBinaryProgress:
        args.method === 'machine/acp-capabilities-refresh' ||
        args.method === 'machine/acp-binary-install'
          ? args.onAcpBinaryProgress
          : undefined,
      onAcpAuthenticationProgress:
        args.method === 'machine/acp-authenticate' ? args.onAcpAuthenticationProgress : undefined,
      startedAtMs,
    });

    let requestAppended = false;
    let cancellationRequested = false;
    let cancellationAppended = false;
    const appendCancellation = (): void => {
      if (cancellationAppended) return;
      cancellationAppended = true;
      if (args.method === 'session/history-subscribe') {
        void this.requestSessionHistorySubscription({
          ...args.params,
          ownerSessionId: args.ownerSessionId,
          subscription: { action: 'close', id: args.params.subscription.id },
        }).catch(() => undefined);
      } else {
        void this.appendMachineAcpCapabilitiesRefreshCancel(requestId).catch(() => undefined);
      }
    };
    const handleAbort = (): void => {
      const pending = this.responseDispatcher.takePending(requestId);
      if (!pending) return;
      cancellationRequested = true;
      pending.resolve(null);
      if (requestAppended) {
        appendCancellation();
      }
    };
    abortSignal?.addEventListener('abort', handleAbort, { once: true });
    if (abortSignal?.aborted) {
      handleAbort();
    }

    try {
      if (cancellationRequested) {
        return await promise;
      }
      const envelope = {
        jsonrpc: JSON_RPC_VERSION,
        id: requestId,
        rpcVersion: this.options.rpcVersion ?? LORO_STREAMS_RPC_VERSION,
        machineId: this.options.machineId,
        workspaceId: this.options.workspaceId,
        replyTo: this.responseDispatcher.getResponseStreamId(),
        sentAt: now,
        expiresAt: now + timeoutMs,
      } as const;
      let request: LoroStreamsRpcRequest;
      switch (args.method) {
        case 'machine/status':
          // Forward only the capability-gated flag; older daemons get the empty params.
          request = {
            ...envelope,
            method: args.method,
            params: args.params,
          };
          break;
        case 'machine/preview-control':
        case 'machine/automation-control':
          request = { ...envelope, method: args.method, params: {} };
          break;
        case 'machine/ping':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'machine/restart':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'machine/upgrade':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'machine/provider-rate-limits-refresh':
        case 'machine/acp-capabilities-refresh':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'machine/acp-authenticate':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'machine/sorbet-control':
        case 'machine/git-host-control':
        case 'machine/bot-triggers':
        case 'machine/bot-requests':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'machine/agent-config':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'machine/acp-binary-status':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'machine/acp-binary-install':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'machine/memory':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'machine/memory-repo':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'machine/pi-extensions':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'machine/bug-report':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'session/cancel':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'session/live-status':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'session/withdraw-input':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'session/steer':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'session/goal':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'session/terminate':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'session/fork':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'session/generate-title':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'session/edit-and-resend':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'session/queue-operation':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'session/dispatch-turn':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'session/history-read':
        case 'session/history-subscribe':
        case 'session/history-unsubscribe':
        case 'session/history-write':
          request = {
            ...envelope,
            method: args.method,
            params: await encryptCodeCollabV2RpcPayload(args.ownerSessionId, args.params),
          };
          break;
        case 'code-collab/open-text':
          request = {
            ...envelope,
            method: args.method,
            params: await encryptCodeCollabV2RpcPayload(args.ownerSessionId, args.params),
          };
          break;
        case 'code-collab/refresh-text':
          request = {
            ...envelope,
            method: args.method,
            params: await encryptCodeCollabV2RpcPayload(args.ownerSessionId, args.params),
          };
          break;
        case 'code-collab/save-text':
          request = {
            ...envelope,
            method: args.method,
            params: await encryptCodeCollabV2RpcPayload(args.ownerSessionId, args.params),
          };
          break;
        case 'code-collab/open-diff-manifest':
        case 'code-collab/read-blob':
        case 'code-collab/open-current-diff':
          request = {
            ...envelope,
            method: args.method,
            params: await encryptCodeCollabV2RpcPayload(args.ownerSessionId, args.params),
          };
          break;
        case 'code-collab/open-all-changes-diff':
          request = {
            ...envelope,
            method: args.method,
            params: await encryptCodeCollabV2RpcPayload(args.ownerSessionId, args.params),
          };
          break;
        case 'code-collab/open-turn-diff':
          request = {
            ...envelope,
            method: args.method,
            params: await encryptCodeCollabV2RpcPayload(args.ownerSessionId, args.params),
          };
          break;
        case 'code-collab/init-directory':
        case 'code-collab/search-files':
        case 'code-collab/list-dir':
        case 'code-collab/check-paths':
          request = {
            ...envelope,
            method: args.method,
            params: await encryptCodeCollabV2RpcPayload(args.ownerSessionId, args.params),
          };
          break;
        case 'code-collab/lsp-definition':
          request = {
            ...envelope,
            method: args.method,
            params: await encryptCodeCollabV2RpcPayload(args.ownerSessionId, args.params),
          };
          break;
        case 'code-collab/lsp-references':
          request = {
            ...envelope,
            method: args.method,
            params: await encryptCodeCollabV2RpcPayload(args.ownerSessionId, args.params),
          };
          break;
        case 'code-collab/v3-query':
        case 'code-collab/v3-read':
        case 'code-collab/v3-diff':
        case 'code-collab/v3-diff-read':
        case 'code-collab/v3-save': {
          if (
            !isValidPlainStreamsCodeCollabV3ReplyTo(
              envelope.replyTo,
              envelope.workspaceId,
              envelope.machineId
            )
          ) {
            this.responseDispatcher.takePending(requestId)?.resolve(null);
            return { status: 'error', code: 'invalid_request' };
          }
          const requiredKind =
            args.method === 'code-collab/v3-save'
              ? ('machine-write-pop-v1' as const)
              : ('session-read-pop-v1' as const);
          // Session members can open the outer content envelope. Never put plaintext
          // path, draft, digest or upload metadata in that shared envelope.
          let wireParams: Record<string, unknown> | undefined =
            args.method === 'code-collab/v3-save' ? undefined : args.params;
          let intentDigest = wireParams ? await computeCodeCollabV3IntentDigest(wireParams) : '';
          const rawProof = await args.signProof({
            sealSave:
              args.method === 'code-collab/v3-save'
                ? async (key) => {
                    const nonce = crypto.getRandomValues(new Uint8Array(12));
                    const ciphertext = await crypto.subtle.encrypt(
                      {
                        name: 'AES-GCM',
                        iv: nonce,
                        additionalData: sharedRpcTextEncoder.encode(args.method),
                      },
                      key,
                      sharedRpcTextEncoder.encode(JSON.stringify(args.params))
                    );
                    wireParams = {
                      sessionId: args.sessionId,
                      nonce: bytesToBase64Url(nonce),
                      ciphertext: bytesToBase64Url(new Uint8Array(ciphertext)),
                    };
                    intentDigest = await computeCodeCollabV3IntentDigest(wireParams);
                    return intentDigest;
                  }
                : undefined,
            bindReplyKey: (key) => {
              if (v3Reply) v3Reply.key = key;
            },
            method: args.method,
            requiredKind,
            workspaceId: envelope.workspaceId,
            machineId: envelope.machineId,
            sessionId: args.sessionId,
            ownerSessionId: args.ownerSessionId,
            requestId: envelope.id,
            replyTo: envelope.replyTo,
            expiresAt: envelope.expiresAt,
            intentDigest,
          });
          const parsedProof = CodeCollabV3StreamsRequestProofSchema.safeParse(rawProof);
          if (
            !wireParams ||
            !v3Reply?.key ||
            !parsedProof.success ||
            parsedProof.data.requestId !== envelope.id ||
            parsedProof.data.replyTo !== envelope.replyTo ||
            parsedProof.data.expiresAt !== envelope.expiresAt ||
            parsedProof.data.intentDigest !== intentDigest ||
            (requiredKind === 'machine-write-pop-v1' &&
              parsedProof.data.kind !== 'machine-write-pop-v1')
          ) {
            this.responseDispatcher.takePending(requestId)?.resolve(null);
            return { status: 'error', code: 'permission_denied' };
          }
          v3Reply.popSignature = parsedProof.data.popSignature;
          request = {
            ...envelope,
            method: args.method,
            params: await encryptCodeCollabV2RpcPayload(args.ownerSessionId, {
              v3Proof: parsedProof.data,
              params: wireParams,
            }),
          };
          break;
        }
        case 'file/download-chunk':
        case 'file/preview':
        case 'file/list-dir':
          request = {
            ...envelope,
            method: args.method,
            params: await encryptCodeCollabV2RpcPayload(args.ownerSessionId, args.params),
          };
          break;
        case 'session/preview-create':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'session/preview-revoke':
        case 'session/preview-status':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'android-emulator/control':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'session/automation-control':
          request = {
            ...envelope,
            method: args.method,
            params: await encryptCodeCollabV2RpcPayload(args.ownerSessionId, args.params),
          };
          break;
        case 'ios-simulator/control':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'project/probe-local-member':
        case 'local-project/git-state':
        case 'local-project/list-branches':
          request = { ...envelope, method: args.method, params: args.params };
          break;
        case 'local-project/control':
          request = { ...envelope, method: args.method, params: args.params };
          break;
      }

      const appendStartedAtMs = Date.now();
      this.options.trace?.('machine rpc transport append start', {
        ...traceContext,
        elapsedMs: appendStartedAtMs - startedAtMs,
        requestStreamId: this.requestStreamId,
        responseStreamId: this.responseDispatcher.getResponseStreamId(),
      });
      const hasProgressCallbacks =
        (args.method === 'machine/acp-capabilities-refresh' &&
          args.onAcpBinaryProgress !== undefined) ||
        (args.method === 'machine/acp-binary-install' && args.onAcpBinaryProgress !== undefined) ||
        (args.method === 'machine/acp-authenticate' &&
          args.onAcpAuthenticationProgress !== undefined);
      const appendPromise = (async () => {
        if (this.options.encryptedQuery) {
          const outcome = await this.options.encryptedQuery(
            request.method,
            request.params,
            timeoutMs
          );
          if (outcome && !this.stopped)
            await this.responseDispatcher.acceptAuthenticatedResponse({
              jsonrpc: JSON_RPC_VERSION,
              id: requestId,
              rpcVersion: request.rpcVersion,
              machineId: request.machineId,
              method: request.method,
              ...outcome,
            });
          return;
        }
        const sign = this.options.signSessionControl;
        const signedControl =
          sign &&
          (request.method === 'session/cancel' ||
            request.method === 'session/steer' ||
            request.method === 'session/withdraw-input');
        if (!signedControl && this.options.proxyCall && !cancellable && !hasProgressCallbacks) {
          const outcome = await this.options.proxyCall(request.method, request.params, timeoutMs);
          if (outcome !== 'fallback') {
            if (outcome && !this.stopped) {
              await this.responseDispatcher.acceptAuthenticatedResponse({
                jsonrpc: JSON_RPC_VERSION,
                id: requestId,
                rpcVersion: request.rpcVersion,
                machineId: request.machineId,
                method: request.method,
                ...(outcome.ok
                  ? { result: outcome.result }
                  : {
                      error: {
                        code: outcome.code ?? 'request_failed',
                        message: outcome.error,
                        ...(outcome.data !== undefined ? { data: outcome.data } : {}),
                      },
                    }),
              });
            } else if (!outcome && !this.stopped) {
              this.responseDispatcher.takePending(requestId)?.resolve(null);
            }
            return;
          }
          await this.responseDispatcher.start();
        } else if (this.options.proxyCall) {
          await this.responseDispatcher.start();
        }
        const streamClient = this.options.streamClient;
        if (!streamClient) throw new Error('RPC transport unavailable');
        if (signedControl) {
          const intent = JSON.stringify(request);
          const requestToken = await sign(intent, requestId);
          if (
            this.stopped ||
            Date.now() - startedAtMs >= timeoutMs ||
            (this.options.now?.() ?? Date.now()) >= request.expiresAt
          )
            return;
          await streamClient.appendJson(this.requestStreamId, {
            ...envelope,
            method: request.method,
            params: { intent, requestToken },
          });
          this.responseDispatcher.markAppendFinished(requestId);
          return;
        }
        if (
          args.method === 'code-collab/v3-save' &&
          (this.stopped ||
            args.isRevoked?.() ||
            Date.now() - startedAtMs >= timeoutMs ||
            (this.options.now?.() ?? Date.now()) >= request.expiresAt)
        ) {
          this.responseDispatcher
            .takePending(requestId)
            ?.resolve({ status: 'error', code: 'permission_denied' });
          return;
        }
        const serializedV3Request = isCodeCollabV3RemoteMethod(request.method)
          ? JSON.stringify(request)
          : undefined;
        if (
          serializedV3Request !== undefined &&
          utf8ByteLength(serializedV3Request) > CODE_COLLAB_V3_MAX_MESSAGE_BYTES
        ) {
          this.responseDispatcher
            .takePending(requestId)
            ?.resolve({ status: 'error', code: 'invalid_request' });
          return;
        }
        const retryDelays = TRANSIENT_APPEND_RETRY_METHODS.has(request.method)
          ? TRANSIENT_GATEWAY_RETRY_DELAYS_MS
          : [];
        for (let attempt = 0; ; attempt += 1) {
          try {
            if (serializedV3Request !== undefined && streamClient.appendRawJson) {
              await streamClient.appendRawJson(this.requestStreamId, serializedV3Request);
            } else {
              await streamClient.appendJson(this.requestStreamId, request);
            }
            break;
          } catch (error) {
            const baseDelay = retryDelays[attempt];
            const delay =
              baseDelay === undefined ? undefined : transientGatewayRetryDelayMs(baseDelay);
            if (
              delay === undefined ||
              this.stopped ||
              !(error instanceof LoroStreamsGatewayError) ||
              !isTransientGatewayStatus(error.status) ||
              Date.now() + delay >= startedAtMs + timeoutMs
            )
              throw error;
            await new Promise((resolve) => setTimeout(resolve, delay));
          }
        }
        requestAppended = true;
        this.responseDispatcher.markAppendFinished(requestId);
        if (cancellationRequested) {
          appendCancellation();
        }
        this.options.trace?.('machine rpc transport append finished', {
          ...traceContext,
          durationMs: Date.now() - appendStartedAtMs,
          elapsedMs: Date.now() - startedAtMs,
          requestStreamId: this.requestStreamId,
          responseStreamId: this.responseDispatcher.getResponseStreamId(),
        });
      })();
      const firstSettled = await Promise.race([
        appendPromise.then(() => ({ type: 'append' as const })),
        promise.then((result) => ({ type: 'response' as const, result })),
      ]);
      if (firstSettled.type === 'response') {
        if (firstSettled.result === null && cancellable) {
          cancellationRequested = true;
          if (requestAppended) {
            appendCancellation();
          }
        }
        void appendPromise.catch((error: unknown) => {
          this.options.trace?.('machine rpc transport late append failed', {
            ...traceContext,
            elapsedMs: Date.now() - startedAtMs,
            message: error instanceof Error ? error.message : String(error),
          });
        });
        return firstSettled.result;
      }

      const result = await promise;
      if (result === null && requestAppended && cancellable) {
        cancellationRequested = true;
        appendCancellation();
      }
      return result;
    } catch (error) {
      const pending = this.responseDispatcher.takePending(requestId);
      if (!pending) {
        return null;
      }

      const isMissingRequestStream =
        error instanceof LoroStreamsGatewayError && error.status === 404;
      const message = isMissingRequestStream
        ? 'Machine RPC request stream is missing; the CLI is not accepting RPC requests.'
        : error instanceof Error
          ? error.message
          : String(error);
      this.options.trace?.('machine rpc transport request failed', {
        ...traceContext,
        elapsedMs: Date.now() - startedAtMs,
        message,
      });
      const errorResponse = toLegacyRpcErrorResponse(
        args.method,
        this.options.machineId,
        {
          code: isMissingRequestStream ? 'machine_rpc_unavailable' : 'request_failed',
          message,
        },
        pending.refreshContext,
        pending.pingContext,
        pending.lifecycleContext,
        pending.binaryContext,
        pending.cancelContext,
        pending.forkContext,
        pending.editAndResendContext,
        pending.steerContext,
        pending.goalContext,
        pending.previewContext,
        pending.localProjectContext,
        pending.dispatchContext,
        pending.historyContext,
        {
          source: 'transport',
          code: isMissingRequestStream ? 'machine_rpc_unavailable' : 'request_failed',
          requestId,
          machineId: this.options.machineId,
        }
      );
      pending.resolve(errorResponse);
      return errorResponse;
    } finally {
      abortSignal?.removeEventListener('abort', handleAbort);
    }
  }

  private machineRpcTraceContext(
    args: {
      readonly method: LoroStreamsRpcMethod;
      readonly timeoutMs: number;
      readonly params: unknown;
    },
    rpcRequestId: string,
    startedAtMs: number
  ): Record<string, unknown> {
    return {
      workspaceId: this.options.workspaceId,
      machineId: this.options.machineId,
      method: args.method,
      rpcRequestId,
      timeoutMs: args.timeoutMs,
      startedAtMs,
      responseStreamId: this.responseDispatcher.getResponseStreamId(),
    };
  }
}
