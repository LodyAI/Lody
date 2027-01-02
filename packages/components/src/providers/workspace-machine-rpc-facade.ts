import { pluginRpcResultSchema } from '@lody/shared/plugins/machine-rpc';
import {
  type CodeCollabOpenDiffManifestRequest,
  type CodeCollabOpenDiffManifestResponse,
  type CodeCollabReadBlobRequest,
  type CodeCollabReadBlobResponse,
} from '@lody/shared';
import {
  machineSupportsAndroidEmulatorProtocol,
  AndroidEmulatorResponseSchema,
  type AndroidEmulatorCommand,
  type AndroidEmulatorResponse,
} from '@lody/shared';
import { type FileDownloadRequest, type FileDownloadResponse } from '@lody/shared';
import {
  InteractionResultSchema,
  type InteractionCommand,
  type InteractionResult,
  FilePreviewV3ResponseSchema,
  MAIN_SESSION_FILE_ROOT_ID,
  MachineMemoryRepoRequestSchema,
  MachineMemoryRepoResponseSchema,
  MemoryProviderResponseSchema,
  ProjectProbeLocalMemberResultSchema,
  isLocalOnlyMemoryProvider,
  machineSupportsAccountMemoryProviders,
  machineSupportsFreshMemoryRead,
  machineSupportsMemoryProviderUninstall,
  machineSupportsBugReportClientLog,
  machineSupportsLocalProjectBranchListing,
  machineSupportsMemoryProviders,
  machineSupportsMemoryRepos,
  AgentConfigControlOperationSchema,
  AgentConfigRpcResultSchema,
  machineOwnsAgentConfig,
  type AgentConfigControlOperation,
  type AgentConfigControlResult,
  MachineGitHostControlOperationSchema,
  MachineGitHostControlResultSchema,
  MachineGitHostRequestSecretEnvelopeSchema,
  MachineGitHostResultSecretEnvelopeSchema,
  MachineBotRequestsOperationSchema,
  MachineBotTriggersOperationSchema,
  SessionBotRequestsResponseSchema,
  SessionBotTriggersResponseSchema,
  machineSupportsBotRequestsControl,
  machineSupportsBotTriggersControl,
  requiredGitHostControlVersion,
  type BotCollabActionErrorCode,
  type MachineBotRequestsOperation,
  type MachineBotTriggersOperation,
  type MachineGitHostControlOperation,
  type MachineGitHostControlResult,
  type SessionBotRequestsResponse,
  type SessionBotTriggersResponse,
  type BugReportClientLog,
  type LocalProjectBranchListResult,
  type MachineMemoryRepoRequest,
  type MachineMemoryRepoResponse,
  type MemoryProviderRequest,
  type MemoryProviderResponse,
  type ProjectProbeLocalMemberResult,
} from '@lody/shared';
import {
  LocalMachineRpcRequestSchema,
  SorbetCredentialsResultSchema,
  SorbetHostSettingsResultSchema,
  SorbetPluginsResultSchema,
  SorbetProvidersResultSchema,
  SorbetRemoteControlOperationSchema,
  SorbetRemoteControlResultSchema,
  SorbetRemoteResultEnvelopeSchema,
} from '@lody/shared/local-machine-rpc';
import {
  CODE_COLLAB_V3_MAX_MESSAGE_BYTES,
  CodeCollabV3ContextRequestSchema,
  CodeCollabV3ContextResponseSchema,
  CodeCollabV3DiffReadRequestSchema,
  CodeCollabV3DiffRequestSchema,
  CodeCollabV3QueryRequestSchema,
  CodeCollabV3ReadRequestSchema,
  CodeCollabV3SaveRequestSchema,
  measureCodeCollabV3MessageBytes,
  safeParseCodeCollabV3DiffReadResponseForRequest,
  safeParseCodeCollabV3DiffResponseForRequest,
  safeParseCodeCollabV3QueryResponseForRequest,
  safeParseCodeCollabV3ReadResponseForRequest,
  safeParseCodeCollabV3SaveResponseForRequest,
  type CodeCollabV3ContextRequest,
  type CodeCollabV3ContextResponse,
  type CodeCollabV3DiffReadRequest,
  type CodeCollabV3DiffReadResponse,
  type CodeCollabV3DiffRequest,
  type CodeCollabV3DiffResponse,
  type CodeCollabV3ErrorResponse,
  type CodeCollabV3Method,
  type CodeCollabV3QueryRequest,
  type CodeCollabV3QueryResponse,
  type CodeCollabV3ReadRequest,
  type CodeCollabV3ReadResponse,
  type CodeCollabV3SaveRequest,
  type CodeCollabV3SaveResponse,
} from '@lody/shared/code-collab-v3';
import type { CodeCollabV3Plane } from '@lody/shared';
import {
  createRpcSecretRecipient,
  encryptRpcSecret,
  requestSealedAgentConfig,
  requireRpcSecretPeer,
} from '@lody/loro-streams-rpc';
import type { PreviewControlOperation } from '@lody/shared';
import { mintPreviewControlProof } from '@/lib/preview-control-api';
import { getAutomationProofIssuer } from '@/lib/cloud-http-port';
import {
  sessionControlProofOperation,
  type RemoteAutomationOperation,
  type RemoteAutomationResult,
} from '@lody/shared/automations';
import type { LocalFilePreviewResource } from '@lody/shared/local-file-preview';
import type {
  BotOwnerProofSigner,
  LoroStreamsMachineRpcClient,
  LocalProjectGitStateRpcResponse,
  LocalProjectListBranchesRpcResponse,
  SealedControlRpcFailure,
  SealedControlRpcMethod,
  SealedControlRpcParams,
  SealedControlRpcResponseMap,
} from '@lody/loro-streams-rpc';
import {
  McpToolListResultSchema,
  McpAuthenticationResultSchema,
  MCP_LOCAL_AUTHENTICATION_PROTOCOL_VERSION,
  SORBET_CREDENTIALS_PROTOCOL_VERSION,
  SORBET_PROVIDERS_CATALOG_PROTOCOL_VERSION,
  SORBET_PROVIDERS_PRECONFIG_MODELS_PROTOCOL_VERSION,
  SORBET_PROVIDERS_UPDATE_PROTOCOL_VERSION,
  SORBET_PROVIDER_ENDPOINTS_PROTOCOL_VERSION,
  SORBET_LOCAL_PROVIDERS_PROTOCOL_VERSION,
  SORBET_HOST_SETTINGS_PROTOCOL_VERSION,
  SORBET_HOST_SETTINGS_HARNESS_FEEDBACK_PROTOCOL_VERSION,
  SORBET_HOST_SETTINGS_CLEAR_PROTOCOL_VERSION,
  SORBET_HOST_SETTINGS_LOCALE_PROTOCOL_VERSION,
  SORBET_PLUGINS_PROTOCOL_VERSION,
  SORBET_PLUGINS_COMPATIBILITY_PROTOCOL_VERSION,
  SORBET_REMOTE_RPC_PROTOCOL_VERSION,
  MACHINE_PROTOCOL_CAPABILITIES,
  E2EE_SESSION_EDIT_AND_RESEND_PROTOCOL_VERSION,
  E2EE_SESSION_FORK_PROTOCOL_VERSION,
  MCP_TOOL_DISCOVERY_PROTOCOL_VERSION,
  machineSupportsProtocolCapability,
  type WorkspaceMcpServerMeta,
  DEFAULT_PREVIEW_CREATE_TIMEOUT_MS,
  getServerNow,
  machineSupportsPiExtensions,
  machineSupportsSubagentCancellation,
  machineSupportsIosSimulatorProtocol,
  machineSupportsDirectWebPreviewControl,
  machineSupportsPreviewControlProtocol,
  IosSimulatorResponseSchema,
  type IosSimulatorCommand,
  type IosSimulatorResponse,
  type MachineProtocolCapabilities,
  type AgentConfigId,
  type CodeCollabRole,
  type CodeCollabV2CheckPathsOk,
  type CodeCollabV2CheckPathsRequest,
  type CodeCollabV2Error,
  type CodeCollabV2FileIndexRequest,
  type CodeCollabV2FileIndexSnapshot,
  type CodeCollabV2InitDirectoryOk,
  type CodeCollabV2InitDirectoryRequest,
  type CodeCollabV2ListDirOk,
  type CodeCollabV2ListDirRequest,
  type CodeCollabV2LspUnsupported,
  type CodeCollabV2OpenAllChangesDiffRequest,
  type CodeCollabV2OpenAllChangesDiffResponse,
  type CodeCollabV2SearchFilesOk,
  type CodeCollabV2SearchFilesRequest,
  type CodeCollabV2OpenCurrentDiffRequest,
  type CodeCollabV2OpenCurrentDiffResponse,
  type CodeCollabV2OpenTextOk,
  type CodeCollabV2OpenTextRequest,
  type CodeCollabV2OpenTurnDiffRequest,
  type CodeCollabV2OpenTurnDiffResponse,
  type CodeCollabV2RefreshTextRequest,
  type CodeCollabV2RefreshTextResponse,
  type CodeCollabV2SaveTextRequest,
  type CodeCollabV2SaveTextResponse,
  type FilePreviewV3Request,
  type FilePreviewV3Response,
  FILE_PREVIEW_PROTOCOL_VERSION,
  filePreviewV3Error,
  type LocalMachineRpcRequest,
  type LocalMachineRpcResult,
  type LocalProjectControlRequest,
  type LocalProjectControlResponse,
  type LocalProjectId,
  type MachineBugReportResponse,
  type MachineId,
  type MachinePiExtensionsResponse,
  type SendLocalMachineRpcResult,
  type SessionCancelResponse,
  type SessionDispatchTurnResponse,
  type SessionQueueOperation,
  matchedSessionQueueResponse,
  SessionQueueOperationSchema,
  type SessionId,
  SessionLiveStatusResponseSchema,
  type SessionLiveStatusResponse,
  type SessionPreviewCreateResponse,
  type SessionPreviewEndpointAcquireResponse,
  type SessionPreviewEndpointReleaseResponse,
  type SessionPreviewRevokeResponse,
  type SessionPreviewStatusResponse,
  type PreviewTarget,
  type PreviewTargetApproval,
  type SessionSteerResponse,
  type SessionGoalAction,
  type SessionGoalResponse,
  type SessionTerminateResponse,
  type SessionForkResponse,
  type SessionForkSpec,
  type SessionGenerateTitleResponse,
  type SessionGenerateTitleSpec,
  type SessionEditAndResendResponse,
  type SessionEditAndResendSpec,
  type SessionTurnInputConfig,
  type WorkspaceId,
  machineSupportsSessionTitleRegeneration,
  sessionForkFailure,
  sessionGenerateTitleFailure,
  sessionEditAndResendFailure,
} from '@lody/shared';
import { createAsyncConcurrencyGate } from '@/lib/async-concurrency-gate';
import { adaptLocalProjectControlRequestToMachine } from '@lody/shared';
import { unsupportedLocalProjectControlResponse } from '@/lib/local-project-rpc-file-provider';
import {
  protectedFileWriteDeniedMessage,
  protectedPreviewControlDeniedMessage,
  workspaceFeatureUnavailableMessage,
} from '@/lib/workspace-feature';
import { isE2eeReadQuery } from '@lody/shared/e2ee-rpc';
import { getIpcServices, sendLocalSessionControl } from '@/lib/electron-ipc-client';
import type { WorkspaceTargetRouter } from './workspace-target-router';

const LOCAL_MACHINE_ID_READY_TIMEOUT_MS = 2_000;
const CODE_COLLAB_DIFF_RPC_CONCURRENCY_LIMIT = 4;

type LocalMachineRpcSender = (
  message: LocalMachineRpcRequest
) => Promise<SendLocalMachineRpcResult>;

type CodeCollabRequestOptions = {
  timeoutMs?: number;
  ownerSessionId?: SessionId | string;
};

type LspRequest = {
  readonly sessionId: SessionId;
  readonly path: string;
  readonly line?: number;
  readonly character?: number;
};

export type EncryptedFeatureRequestOptions = {
  requestId?: string;
  signal?: AbortSignal;
  /** Refuse to sign with any other device. */
  expectedDevice?: string;
  /** Names the device that signs, before the request leaves. */
  onPrepared?: (requesterDevice: string) => void;
};

export type CodeCollabV3RemotePlane = Exclude<CodeCollabV3Plane, 'local'>;
export type CodeCollabV3DataMethod = Exclude<CodeCollabV3Method, 'code-collab/v3-context'>;
export type CodeCollabV3DataParams =
  | CodeCollabV3QueryRequest
  | CodeCollabV3ReadRequest
  | CodeCollabV3DiffRequest
  | CodeCollabV3DiffReadRequest
  | CodeCollabV3SaveRequest;

/**
 * Injection point for verified remote Code Collab v3 plane transports (Streams / E2EE).
 * The caller supplies both the verified target context snapshot provider and the
 * plane-specific request sender that enforces <= 262,144 byte wire budgets and per-call auth.
 */
export type CodeCollabV3RemotePlaneAdapter = {
  readonly getVerifiedContext: (input: {
    readonly plane: CodeCollabV3RemotePlane;
    readonly machineId: MachineId;
    readonly params: CodeCollabV3ContextRequest;
    readonly options?: CodeCollabRequestOptions;
  }) => Promise<CodeCollabV3ContextResponse | null>;
  readonly sendRequest: (input: {
    readonly plane: CodeCollabV3RemotePlane;
    readonly machineId: MachineId;
    readonly method: CodeCollabV3DataMethod;
    readonly params: CodeCollabV3DataParams;
    readonly options?: CodeCollabRequestOptions;
  }) => Promise<unknown>;
};

export type WorkspaceMachineRpcFacadeDeps = {
  waitForContentAdmission?: () => Promise<void>;
  /**
   * Optional verified remote plane adapters for Streams and E2EE Code Collab v3.
   * Omitted by default so remote planes stay on legacy protocols until verified end-to-end.
   */
  codeCollabV3Remote?: Partial<Record<CodeCollabV3RemotePlane, CodeCollabV3RemotePlaneAdapter>>;
  requestEncryptedFeature?: (
    request: LocalMachineRpcRequest,
    options?: EncryptedFeatureRequestOptions
  ) => Promise<import('@lody/shared/local-machine-rpc').LocalMachineRpcResponse>;
  desktopSessionControl?: NonNullable<
    ReturnType<typeof getIpcServices>
  >['sessionControl']['remote'];
  getSessionToken?: () => string | null;
  /** Signs operation-bound owner proofs for ordinary remote Streams `machine/bot-triggers` and `machine/bot-requests`. */
  signBotOwnerProof?: BotOwnerProofSigner;
  /** Encrypted content: remote file work uses only `requestEncryptedFeature`, when the host has it. */
  protectedContent?: boolean;
  /** Verified ledger role for display gates; the receiving machine still authorizes every request. */
  protectedCodeCollabRole?: () => CodeCollabRole;
  /** Trusted same-computer control/file surfaces only; never enables network RPC. */
  isLocalControlMachine?: (machineId: MachineId) => boolean;
  workspaceId: WorkspaceId;
  targetRouter: Pick<WorkspaceTargetRouter, 'getPlaneForMachine' | 'resolvePlaneForMachine'>;
  getMachineProtocolCapabilities: (
    machineId: MachineId
  ) => Promise<MachineProtocolCapabilities | undefined>;
  getMachineRpcClient: (machineId: MachineId) => Promise<LoroStreamsMachineRpcClient>;
};

const toCodeCollabTransportError = (error: unknown): CodeCollabV2Error => ({
  status: 'error',
  code: 'transient_io',
  message: error instanceof Error ? error.message : String(error),
  retryable: true,
});

const getPlatformLocalMachineRpcSender = (): LocalMachineRpcSender | undefined =>
  getIpcServices()?.machineRpc.send;

const isSealedControlFailure = (response: object): response is SealedControlRpcFailure =>
  'success' in response && response.success === false;

/** Why a sealed control request (Sorbet, Git host, Bot connectors) did not reach a working machine handler. */
function sealedControlFailureMessage(
  label: string,
  failure: SealedControlRpcFailure | null
): string {
  if (!failure) return `${label}: the machine did not respond in time.`;
  if (failure.error === 'machine_rpc_unavailable') {
    return `${label}: the machine is not accepting requests. A cloud machine may be asleep; wake it and try again.`;
  }
  return `${label} request failed on the machine: ${failure.message}`;
}

export function createWorkspaceMachineRpcFacade(deps: WorkspaceMachineRpcFacadeDeps) {
  /** Refuses with an update message when the machine cannot take part in `rpc-secret`. */
  const requireMachineRpcSecret = async (machineId: MachineId) =>
    await requireRpcSecretPeer(await deps.getMachineProtocolCapabilities(machineId));
  const { workspaceId, targetRouter, getMachineRpcClient } = deps;
  const getLocalMachineRpcSender = (): LocalMachineRpcSender | undefined => {
    const sender = getPlatformLocalMachineRpcSender();
    if (!sender) return undefined;
    return async (request) => {
      await deps.waitForContentAdmission?.();
      return sender(request);
    };
  };
  const codeCollabDiffRpcGate = createAsyncConcurrencyGate(CODE_COLLAB_DIFF_RPC_CONCURRENCY_LIMIT);

  const waitForMachineRoute = async (machineId: MachineId): Promise<void> => {
    await deps.waitForContentAdmission?.();
    if (targetRouter.getPlaneForMachine(machineId) !== null) return;
    try {
      await targetRouter.resolvePlaneForMachine(machineId, {
        timeoutMs: LOCAL_MACHINE_ID_READY_TIMEOUT_MS,
      });
    } catch {
      // Keep cloud RPC as the bounded compatibility fallback while Electron
      // startup is still resolving the local machine identity.
    }
  };

  const resolveMachineTargetPlane = async (
    machineId: MachineId,
    options?: { timeoutMs?: number }
  ): Promise<'local' | 'cloud'> => {
    await deps.waitForContentAdmission?.();
    const existing = targetRouter.getPlaneForMachine(machineId);
    if (existing) return existing;
    return await targetRouter.resolvePlaneForMachine(machineId, {
      timeoutMs: options?.timeoutMs ?? LOCAL_MACHINE_ID_READY_TIMEOUT_MS,
    });
  };

  const canUseLocalMachineRpc = async (machineId: MachineId): Promise<boolean> => {
    await deps.waitForContentAdmission?.();
    if (deps.isLocalControlMachine?.(machineId)) {
      if (typeof window === 'undefined' || !window.__LODY_ELECTRON__ || !getLocalMachineRpcSender())
        throw new Error('Local Machine RPC is not available.');
      return true;
    }
    await waitForMachineRoute(machineId);
    return Boolean(
      typeof window !== 'undefined' &&
      window.__LODY_ELECTRON__ &&
      getLocalMachineRpcSender() &&
      targetRouter.getPlaneForMachine(machineId) === 'local'
    );
  };

  const sendLocalMachineRpcRequest = async (
    request: LocalMachineRpcRequest
  ): Promise<LocalMachineRpcResult | CodeCollabV2Error | null> => {
    await deps.waitForContentAdmission?.();
    const sender = getLocalMachineRpcSender();
    if (!sender) {
      return toCodeCollabTransportError(new Error('Local Machine RPC is not available.'));
    }
    const response = await sender(request);
    if (!response.ok) {
      return toCodeCollabTransportError(new Error(response.error));
    }
    return response.result;
  };

  /** Refuse before signing: a missing host port or a non-writer role cannot become a timeout. */
  const protectedRemoteRefusal = (method: string): CodeCollabV2Error | null => {
    if (!deps.protectedContent) return null;
    if (!deps.requestEncryptedFeature)
      return {
        status: 'error',
        code: 'permission_denied',
        retryable: false,
        message: workspaceFeatureUnavailableMessage('rpc'),
      };
    if (!isE2eeReadQuery(method, undefined) && deps.protectedCodeCollabRole?.() !== 'write')
      return {
        status: 'error',
        code: 'permission_denied',
        retryable: false,
        message: protectedFileWriteDeniedMessage(),
      };
    return null;
  };

  const requestCodeCollab = async <TResult>(
    machineId: MachineId,
    localRequest: LocalMachineRpcRequest,
    cloudRequest: (client: LoroStreamsMachineRpcClient) => Promise<TResult | null>
  ): Promise<TResult | CodeCollabV2Error | null> => {
    try {
      if (await canUseLocalMachineRpc(machineId)) {
        return (await sendLocalMachineRpcRequest(localRequest)) as
          | TResult
          | CodeCollabV2Error
          | null;
      }
      const refusal = protectedRemoteRefusal(localRequest.method);
      if (refusal) return refusal;
      if (deps.requestEncryptedFeature) {
        const response = await deps.requestEncryptedFeature(localRequest);
        if (!response.ok) throw new Error(response.error);
        return response.result as TResult;
      }
      return await cloudRequest(await getMachineRpcClient(machineId));
    } catch (error) {
      return toCodeCollabTransportError(error);
    }
  };

  const ownerSessionFields = (options?: CodeCollabRequestOptions) =>
    options?.ownerSessionId === undefined
      ? {}
      : { ownerSessionId: options.ownerSessionId.toString() };

  /**
   * File Preview v3. Its own transport wrapper (rather than `requestCodeCollab`)
   * so a transport failure surfaces as a typed `FilePreviewV3Error` instead of a
   * Code Collab error the preview UI would have to translate.
   */
  const supportsMarkdownLinks = async (machineId: MachineId) =>
    machineSupportsProtocolCapability(
      { protocolCapabilities: await deps.getMachineProtocolCapabilities(machineId) },
      MACHINE_PROTOCOL_CAPABILITIES.markdownFileLinks
    );
  const unsupportedMarkdownLinks = () =>
    filePreviewV3Error('unsupported_protocol', {
      message: 'The agent machine does not support Markdown link resolution.',
      retryable: false,
    });

  const requestFileDownloadChunk = async (
    machineId: MachineId,
    request: FileDownloadRequest,
    ownerSessionId?: string
  ): Promise<FileDownloadResponse> => {
    const capabilities = await deps.getMachineProtocolCapabilities(machineId);
    if (
      !machineSupportsProtocolCapability(
        { protocolCapabilities: capabilities },
        MACHINE_PROTOCOL_CAPABILITIES.fileDownload
      )
    )
      return { status: 'error', code: 'unsupported_protocol' };
    if (
      request.attachment &&
      !machineSupportsProtocolCapability(
        { protocolCapabilities: capabilities },
        MACHINE_PROTOCOL_CAPABILITIES.localAttachmentDownload
      )
    )
      return { status: 'error', code: 'unsupported_protocol' };
    // This is a remote-only path. Same-machine file actions retain local IPC.
    if ((await resolveMachineTargetPlane(machineId)) === 'local')
      return { status: 'error', code: 'unsupported_protocol' };
    const client = await getMachineRpcClient(machineId);
    return (
      (await client.requestFileDownloadChunk({ ...request, ownerSessionId })) ?? {
        status: 'error',
        code: 'transient_io',
      }
    );
  };

  const protectedPreviewUnavailable = (path: string) =>
    filePreviewV3Error('permission_denied', {
      message: workspaceFeatureUnavailableMessage('rpc'),
      path,
      retryable: false,
    });

  const requestFilePreview = async (
    machineId: MachineId,
    request: Omit<FilePreviewV3Request, 'v'>,
    options?: CodeCollabRequestOptions & { workspaceRoot?: string | null }
  ): Promise<FilePreviewV3Response | LocalFilePreviewResource> => {
    const params: FilePreviewV3Request = {
      v: FILE_PREVIEW_PROTOCOL_VERSION,
      sessionId: request.sessionId,
      path: request.path,
      ...(request.rootId === undefined ? {} : { rootId: request.rootId }),
      ...(request.resolveMarkdownLink ? { resolveMarkdownLink: true as const } : {}),
      ...(request.knownDigest === undefined ? {} : { knownDigest: request.knownDigest }),
      ...(request.maxBytes === undefined ? {} : { maxBytes: request.maxBytes }),
    };
    // A member root's path is relative to a directory only the machine knows;
    // the Electron fast path resolves against the main workspace root and would
    // read a different file. Such requests always go to the machine.
    const memberRoot = request.rootId !== undefined && request.rootId !== MAIN_SESSION_FILE_ROOT_ID;
    try {
      const result = await (async () => {
        const isElectron = typeof window !== 'undefined' && window.__LODY_ELECTRON__;
        // A member root on this machine: ask the local daemon, which resolves the
        // root from its registry and authorizes the real path. No remote channel
        // is needed, so this also works in local-only mode.
        if (memberRoot && (await canUseLocalMachineRpc(machineId))) {
          const local = await sendLocalMachineRpcRequest({
            machineId,
            workspaceId,
            method: 'file/preview',
            params,
            ...(options?.ownerSessionId === undefined
              ? {}
              : { ownerSessionId: options.ownerSessionId }),
            timeoutMs: options?.timeoutMs ?? 30_000,
          });
          const parsed = FilePreviewV3ResponseSchema.safeParse(local);
          return parsed.success ? parsed.data : null;
        }
        if (isElectron && !memberRoot) {
          const ipc = getIpcServices();
          if (!ipc) throw new Error('Local file preview is not available.');
          // Main checks persistent machine identity before touching the path. This
          // remains usable when the daemon and its routing/presence are offline.
          const local = await ipc.machineRpc.previewFile({
            machineId,
            path: request.path,
            workspaceRoot: options?.workspaceRoot ?? null,
            ...(request.resolveMarkdownLink ? { resolveMarkdownLink: true as const } : {}),
          });
          if (local !== null) return local;
          const plane = await resolveMachineTargetPlane(machineId);
          if (plane === 'local') {
            return filePreviewV3Error('permission_denied', {
              message: 'The file target does not match this desktop machine.',
              path: request.path,
            });
          }
          if (request.resolveMarkdownLink && !(await supportsMarkdownLinks(machineId)))
            return unsupportedMarkdownLinks();
          if (deps.protectedContent && !deps.requestEncryptedFeature)
            return protectedPreviewUnavailable(request.path);
          if (deps.requestEncryptedFeature) {
            const response = await deps.requestEncryptedFeature({
              machineId,
              workspaceId,
              method: 'file/preview',
              params,
              ...ownerSessionFields(options),
              timeoutMs: options?.timeoutMs ?? 30_000,
            });
            if (!response.ok) throw new Error(response.error);
            return FilePreviewV3ResponseSchema.parse(response.result);
          }
          const client = await getMachineRpcClient(machineId);
          return await client.requestFilePreview({
            ...params,
            ownerSessionId: options?.ownerSessionId,
            timeoutMs: options?.timeoutMs ?? 30_000,
          });
        }
        if (request.resolveMarkdownLink && !(await supportsMarkdownLinks(machineId)))
          return unsupportedMarkdownLinks();
        if (deps.protectedContent && !deps.requestEncryptedFeature)
          return protectedPreviewUnavailable(request.path);
        if (deps.requestEncryptedFeature) {
          const response = await deps.requestEncryptedFeature({
            machineId,
            workspaceId,
            method: 'file/preview',
            params,
            ...ownerSessionFields(options),
            timeoutMs: options?.timeoutMs ?? 30_000,
          });
          if (!response.ok) throw new Error(response.error);
          return FilePreviewV3ResponseSchema.parse(response.result);
        }
        const client = await getMachineRpcClient(machineId);
        return await client.requestFilePreview({
          ...params,
          ownerSessionId: options?.ownerSessionId,
          timeoutMs: options?.timeoutMs ?? 30_000,
        });
      })();
      if (result === null) {
        return filePreviewV3Error('transient_io', {
          message: 'File preview request timed out.',
          path: request.path,
          retryable: true,
        });
      }
      return result;
    } catch (error) {
      return filePreviewV3Error('transient_io', {
        message: error instanceof Error ? error.message : String(error),
        path: request.path,
        retryable: true,
      });
    }
  };

  const requestCodeCollabOpenText = (
    machineId: MachineId,
    request: CodeCollabV2OpenTextRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV2OpenTextOk | CodeCollabV2Error | null> =>
    requestCodeCollab(
      machineId,
      {
        machineId,
        workspaceId,
        method: 'code-collab/open-text',
        params: request,
        ...ownerSessionFields(options),
        timeoutMs: options?.timeoutMs ?? 30_000,
      },
      async (client) =>
        await client.requestCodeCollabOpenText({
          ...request,
          ownerSessionId: options?.ownerSessionId,
          timeoutMs: options?.timeoutMs ?? 30_000,
        })
    );

  /**
   * Electron local file surfaces need an authoritative initial tree/current-diff
   * snapshot before a Flock publication has had a chance to replicate. This is
   * intentionally local-only: remote surfaces continue reading the shared Flock.
   */
  const requestLocalCodeCollabFileIndex = async (
    machineId: MachineId,
    request: CodeCollabV2FileIndexRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV2FileIndexSnapshot | CodeCollabV2Error | null> => {
    try {
      if (!(await canUseLocalMachineRpc(machineId))) {
        return toCodeCollabTransportError(
          new Error('Local Code Collab file-index RPC is not available for this machine.')
        );
      }
      return (await sendLocalMachineRpcRequest({
        machineId,
        workspaceId,
        method: 'code-collab/get-file-index',
        params: request,
        ...ownerSessionFields(options),
        timeoutMs: options?.timeoutMs ?? 30_000,
      })) as CodeCollabV2FileIndexSnapshot | CodeCollabV2Error | null;
    } catch (error) {
      return toCodeCollabTransportError(error);
    }
  };

  const CODE_COLLAB_V3_CONTEXT_TIMEOUT_MS = 15_000;
  const CODE_COLLAB_V3_LIST_TIMEOUT_MS = 25_000;

  const canUseLocalCodeCollabV3 = async (machineId: MachineId): Promise<boolean> => {
    if (typeof machineId !== 'string' || !machineId.trim()) return false;
    await deps.waitForContentAdmission?.();
    if (typeof window === 'undefined' || !window.__LODY_ELECTRON__ || !getLocalMachineRpcSender()) {
      return false;
    }
    if (deps.isLocalControlMachine) {
      return deps.isLocalControlMachine(machineId);
    }
    await waitForMachineRoute(machineId);
    return targetRouter.getPlaneForMachine(machineId) === 'local';
  };

  const CODE_COLLAB_V3_PERMISSION_ERROR_TOKENS = new Set([
    'permission_denied',
    'forbidden',
    'unauthorized',
    'local_ipc_unauthorized',
    'access_denied',
    'e2ee_feature_unavailable',
    'machine_mismatch',
  ]);

  const isExplicitUnsupportedCodeCollabV3Response = (
    response: Extract<SendLocalMachineRpcResult, { ok: false }>,
    method: CodeCollabV3Method
  ): boolean =>
    response.code === 'method_unavailable' ||
    response.code === 'unsupported_before_dispatch' ||
    (response.code === undefined &&
      (response.error === 'method_unavailable' ||
        response.error === 'unsupported_before_dispatch')) ||
    (response.code === 'invalid_input' &&
      response.error === `unsupported machine-rpc method '${method}'`);

  const toCodeCollabV3FailureResponse = (
    response: Extract<SendLocalMachineRpcResult, { ok: false }>
  ): CodeCollabV3ErrorResponse => {
    if (
      (response.code && CODE_COLLAB_V3_PERMISSION_ERROR_TOKENS.has(response.code)) ||
      CODE_COLLAB_V3_PERMISSION_ERROR_TOKENS.has(response.error)
    ) {
      return { status: 'error', code: 'permission_denied' };
    }
    if (
      response.code === 'timeout' ||
      response.error === 'request_timeout' ||
      response.error === 'timeout' ||
      /timed out/i.test(response.error)
    ) {
      return { status: 'error', code: 'unavailable', retryable: true };
    }
    return { status: 'error', code: 'unavailable' };
  };

  const toCodeCollabV3ThrownError = (error: unknown): CodeCollabV3ErrorResponse => {
    const message = error instanceof Error ? error.message : String(error);
    if (CODE_COLLAB_V3_PERMISSION_ERROR_TOKENS.has(message)) {
      return { status: 'error', code: 'permission_denied' };
    }
    if (/timed out|\btimeout\b/i.test(message)) {
      return { status: 'error', code: 'unavailable', retryable: true };
    }
    return { status: 'error', code: 'unavailable' };
  };

  const sendLocalCodeCollabV3Request = async <TParams, TResponse>(
    machineId: MachineId,
    method: CodeCollabV3Method,
    params: TParams,
    requestSchema: {
      safeParse: (
        input: unknown
      ) => { success: true; data: TParams } | { success: false; error: unknown };
    },
    parseResponse: (raw: unknown, parsedParams: TParams) => TResponse | null,
    options: CodeCollabRequestOptions | undefined,
    defaultTimeoutMs: number
  ): Promise<TResponse | CodeCollabV3ErrorResponse | null> => {
    let canUseLocal = false;
    try {
      canUseLocal = await canUseLocalCodeCollabV3(machineId);
    } catch (error) {
      return toCodeCollabV3ThrownError(error);
    }
    if (!canUseLocal) {
      return null;
    }
    const parsedParams = requestSchema.safeParse(params);
    if (!parsedParams.success) {
      return { status: 'error', code: 'invalid_request' };
    }
    const sender = getLocalMachineRpcSender();
    if (!sender) {
      return null;
    }
    const parsedRequest = LocalMachineRpcRequestSchema.safeParse({
      machineId,
      workspaceId,
      method,
      params: parsedParams.data,
      ...ownerSessionFields(options),
      timeoutMs: options?.timeoutMs ?? defaultTimeoutMs,
    });
    if (!parsedRequest.success) {
      return { status: 'error', code: 'invalid_request' };
    }
    if (measureCodeCollabV3MessageBytes(parsedRequest.data) > CODE_COLLAB_V3_MAX_MESSAGE_BYTES) {
      return { status: 'error', code: 'invalid_request' };
    }
    try {
      const response = await sender(parsedRequest.data);
      if (measureCodeCollabV3MessageBytes(response) > CODE_COLLAB_V3_MAX_MESSAGE_BYTES) {
        return { status: 'error', code: 'unavailable' };
      }
      if (!response.ok) {
        const failure = toCodeCollabV3FailureResponse(response);
        if (
          method === 'code-collab/v3-context' &&
          failure.code === 'unavailable' &&
          !failure.retryable &&
          isExplicitUnsupportedCodeCollabV3Response(response, method)
        ) {
          return null;
        }
        return failure;
      }
      const parsedResponse = parseResponse(response.result, parsedParams.data);
      if (parsedResponse === null) {
        return { status: 'error', code: 'unavailable' };
      }
      return parsedResponse;
    } catch (error) {
      return toCodeCollabV3ThrownError(error);
    }
  };

  const requestLocalCodeCollabV3Context = (
    machineId: MachineId,
    params: CodeCollabV3ContextRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV3ContextResponse | null> =>
    sendLocalCodeCollabV3Request(
      machineId,
      'code-collab/v3-context',
      params,
      CodeCollabV3ContextRequestSchema,
      (raw) => {
        const parsed = CodeCollabV3ContextResponseSchema.safeParse(raw);
        return parsed.success ? parsed.data : null;
      },
      options,
      CODE_COLLAB_V3_CONTEXT_TIMEOUT_MS
    );

  const requestLocalCodeCollabV3Query = (
    machineId: MachineId,
    params: CodeCollabV3QueryRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV3QueryResponse | null> =>
    sendLocalCodeCollabV3Request(
      machineId,
      'code-collab/v3-query',
      params,
      CodeCollabV3QueryRequestSchema,
      (raw, parsedParams) => {
        const parsed = safeParseCodeCollabV3QueryResponseForRequest(parsedParams, raw);
        return parsed.success ? parsed.data : null;
      },
      options,
      CODE_COLLAB_V3_LIST_TIMEOUT_MS
    );

  const requestLocalCodeCollabV3Diff = (
    machineId: MachineId,
    params: CodeCollabV3DiffRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV3DiffResponse | null> =>
    sendLocalCodeCollabV3Request(
      machineId,
      'code-collab/v3-diff',
      params,
      CodeCollabV3DiffRequestSchema,
      (raw, parsedParams) => {
        const parsed = safeParseCodeCollabV3DiffResponseForRequest(parsedParams, raw);
        return parsed.success ? parsed.data : null;
      },
      options,
      CODE_COLLAB_V3_LIST_TIMEOUT_MS
    );

  const CODE_COLLAB_V3_CONTENT_TIMEOUT_MS = 30_000;

  const requestLocalCodeCollabV3Read = (
    machineId: MachineId,
    params: CodeCollabV3ReadRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV3ReadResponse | null> =>
    sendLocalCodeCollabV3Request(
      machineId,
      'code-collab/v3-read',
      params,
      CodeCollabV3ReadRequestSchema,
      (raw, parsedParams) => {
        const parsed = safeParseCodeCollabV3ReadResponseForRequest(parsedParams, raw);
        return parsed.success ? parsed.data : null;
      },
      options,
      CODE_COLLAB_V3_CONTENT_TIMEOUT_MS
    );

  const requestLocalCodeCollabV3DiffRead = (
    machineId: MachineId,
    params: CodeCollabV3DiffReadRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV3DiffReadResponse | null> =>
    sendLocalCodeCollabV3Request(
      machineId,
      'code-collab/v3-diff-read',
      params,
      CodeCollabV3DiffReadRequestSchema,
      (raw, parsedParams) => {
        const parsed = safeParseCodeCollabV3DiffReadResponseForRequest(parsedParams, raw);
        return parsed.success ? parsed.data : null;
      },
      options,
      CODE_COLLAB_V3_CONTENT_TIMEOUT_MS
    );

  const requestLocalCodeCollabV3Save = (
    machineId: MachineId,
    params: CodeCollabV3SaveRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV3SaveResponse | null> =>
    sendLocalCodeCollabV3Request(
      machineId,
      'code-collab/v3-save',
      params,
      CodeCollabV3SaveRequestSchema,
      (raw, parsedParams) => {
        const parsed = safeParseCodeCollabV3SaveResponseForRequest(parsedParams, raw);
        return parsed.success ? parsed.data : null;
      },
      options,
      CODE_COLLAB_V3_CONTENT_TIMEOUT_MS
    );

  const sendRemoteCodeCollabV3Request = async <TParams extends CodeCollabV3DataParams, TResponse>(
    plane: CodeCollabV3RemotePlane,
    machineId: MachineId,
    method: CodeCollabV3DataMethod,
    params: TParams,
    requestSchema: {
      safeParse: (
        input: unknown
      ) => { success: true; data: TParams } | { success: false; error: unknown };
    },
    parseResponse: (raw: unknown, parsedParams: TParams) => TResponse | null,
    options: CodeCollabRequestOptions | undefined
  ): Promise<TResponse | CodeCollabV3ErrorResponse | null> => {
    if (deps.protectedContent && plane === 'streams') {
      return { status: 'error', code: 'permission_denied' };
    }
    const adapter = deps.codeCollabV3Remote?.[plane];
    if (!adapter) {
      return null;
    }
    const parsedParams = requestSchema.safeParse(params);
    if (!parsedParams.success) {
      return { status: 'error', code: 'invalid_request' };
    }
    if (measureCodeCollabV3MessageBytes(parsedParams.data) > CODE_COLLAB_V3_MAX_MESSAGE_BYTES) {
      return { status: 'error', code: 'invalid_request' };
    }
    try {
      await deps.waitForContentAdmission?.();
      const raw = await adapter.sendRequest({
        plane,
        machineId,
        method,
        params: parsedParams.data,
        options,
      });
      if (raw == null) return null;
      if (measureCodeCollabV3MessageBytes(raw) > CODE_COLLAB_V3_MAX_MESSAGE_BYTES) {
        return { status: 'error', code: 'unavailable' };
      }
      const parsedResponse = parseResponse(raw, parsedParams.data);
      return parsedResponse ?? { status: 'error', code: 'unavailable' };
    } catch (error) {
      return toCodeCollabV3ThrownError(error);
    }
  };

  const requestCodeCollabV3Context = async (
    plane: CodeCollabV3Plane,
    machineId: MachineId,
    params: CodeCollabV3ContextRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV3ContextResponse | null> => {
    if (plane === 'local') {
      return await requestLocalCodeCollabV3Context(machineId, params, options);
    }
    if (deps.protectedContent && plane === 'streams') {
      return { status: 'error', code: 'permission_denied' };
    }
    const adapter = deps.codeCollabV3Remote?.[plane];
    if (!adapter) return null;
    const parsedParams = CodeCollabV3ContextRequestSchema.safeParse(params);
    if (!parsedParams.success) {
      return { status: 'error', code: 'invalid_request' };
    }
    try {
      await deps.waitForContentAdmission?.();
      const raw = await adapter.getVerifiedContext({
        plane,
        machineId,
        params: parsedParams.data,
        options,
      });
      if (raw == null) return null;
      if (measureCodeCollabV3MessageBytes(raw) > CODE_COLLAB_V3_MAX_MESSAGE_BYTES) {
        return { status: 'error', code: 'unavailable' };
      }
      const parsed = CodeCollabV3ContextResponseSchema.safeParse(raw);
      return parsed.success ? parsed.data : { status: 'error', code: 'unavailable' };
    } catch (error) {
      return toCodeCollabV3ThrownError(error);
    }
  };

  const requestCodeCollabV3Query = (
    plane: CodeCollabV3Plane,
    machineId: MachineId,
    params: CodeCollabV3QueryRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV3QueryResponse | null> =>
    plane === 'local'
      ? requestLocalCodeCollabV3Query(machineId, params, options)
      : sendRemoteCodeCollabV3Request(
          plane,
          machineId,
          'code-collab/v3-query',
          params,
          CodeCollabV3QueryRequestSchema,
          (raw, parsedParams) => {
            const parsed = safeParseCodeCollabV3QueryResponseForRequest(parsedParams, raw);
            return parsed.success ? parsed.data : null;
          },
          options
        );

  const requestCodeCollabV3Read = (
    plane: CodeCollabV3Plane,
    machineId: MachineId,
    params: CodeCollabV3ReadRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV3ReadResponse | null> =>
    plane === 'local'
      ? requestLocalCodeCollabV3Read(machineId, params, options)
      : sendRemoteCodeCollabV3Request(
          plane,
          machineId,
          'code-collab/v3-read',
          params,
          CodeCollabV3ReadRequestSchema,
          (raw, parsedParams) => {
            const parsed = safeParseCodeCollabV3ReadResponseForRequest(parsedParams, raw);
            return parsed.success ? parsed.data : null;
          },
          options
        );

  const requestCodeCollabV3Diff = (
    plane: CodeCollabV3Plane,
    machineId: MachineId,
    params: CodeCollabV3DiffRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV3DiffResponse | null> =>
    plane === 'local'
      ? requestLocalCodeCollabV3Diff(machineId, params, options)
      : sendRemoteCodeCollabV3Request(
          plane,
          machineId,
          'code-collab/v3-diff',
          params,
          CodeCollabV3DiffRequestSchema,
          (raw, parsedParams) => {
            const parsed = safeParseCodeCollabV3DiffResponseForRequest(parsedParams, raw);
            return parsed.success ? parsed.data : null;
          },
          options
        );

  const requestCodeCollabV3DiffRead = (
    plane: CodeCollabV3Plane,
    machineId: MachineId,
    params: CodeCollabV3DiffReadRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV3DiffReadResponse | null> =>
    plane === 'local'
      ? requestLocalCodeCollabV3DiffRead(machineId, params, options)
      : sendRemoteCodeCollabV3Request(
          plane,
          machineId,
          'code-collab/v3-diff-read',
          params,
          CodeCollabV3DiffReadRequestSchema,
          (raw, parsedParams) => {
            const parsed = safeParseCodeCollabV3DiffReadResponseForRequest(parsedParams, raw);
            return parsed.success ? parsed.data : null;
          },
          options
        );

  const requestCodeCollabV3Save = (
    plane: CodeCollabV3Plane,
    machineId: MachineId,
    params: CodeCollabV3SaveRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV3SaveResponse | null> =>
    plane === 'local'
      ? requestLocalCodeCollabV3Save(machineId, params, options)
      : sendRemoteCodeCollabV3Request(
          plane,
          machineId,
          'code-collab/v3-save',
          params,
          CodeCollabV3SaveRequestSchema,
          (raw, parsedParams) => {
            const parsed = safeParseCodeCollabV3SaveResponseForRequest(parsedParams, raw);
            return parsed.success ? parsed.data : null;
          },
          options
        );

  const requestCodeCollabRefreshText = (
    machineId: MachineId,
    request: CodeCollabV2RefreshTextRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV2RefreshTextResponse | CodeCollabV2Error | null> =>
    requestCodeCollab(
      machineId,
      {
        machineId,
        workspaceId,
        method: 'code-collab/refresh-text',
        params: request,
        ...ownerSessionFields(options),
        timeoutMs: options?.timeoutMs ?? 30_000,
      },
      async (client) =>
        await client.requestCodeCollabRefreshText({
          ...request,
          ownerSessionId: options?.ownerSessionId,
          timeoutMs: options?.timeoutMs ?? 30_000,
        })
    );

  const requestCodeCollabSaveText = (
    machineId: MachineId,
    request: CodeCollabV2SaveTextRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV2SaveTextResponse | CodeCollabV2Error | null> =>
    requestCodeCollab(
      machineId,
      {
        machineId,
        workspaceId,
        method: 'code-collab/save-text',
        params: request,
        ...ownerSessionFields(options),
        timeoutMs: options?.timeoutMs ?? 30_000,
      },
      async (client) =>
        await client.requestCodeCollabSaveText({
          ...request,
          ownerSessionId: options?.ownerSessionId,
          timeoutMs: options?.timeoutMs ?? 30_000,
        })
    );

  const getDiffBlobTransportOptions = async (machineId: MachineId) => ({
    supported: machineSupportsProtocolCapability(
      { protocolCapabilities: await deps.getMachineProtocolCapabilities(machineId) },
      MACHINE_PROTOCOL_CAPABILITIES.codeCollabDiffBlobs
    ),
    scope: String(workspaceId),
    persist: !deps.protectedContent && targetRouter.getPlaneForMachine(machineId) === 'cloud',
  });

  const requestCodeCollabOpenDiffManifest = (
    machineId: MachineId,
    request: CodeCollabOpenDiffManifestRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabOpenDiffManifestResponse | CodeCollabV2Error | null> =>
    codeCollabDiffRpcGate(
      async () =>
        await requestCodeCollab(
          machineId,
          {
            machineId,
            workspaceId,
            method: 'code-collab/open-diff-manifest',
            params: request,
            ...ownerSessionFields(options),
            timeoutMs: options?.timeoutMs ?? 30_000,
          },
          async (client) =>
            await client.requestCodeCollabOpenDiffManifest({
              ...request,
              ownerSessionId: options?.ownerSessionId,
              timeoutMs: options?.timeoutMs ?? 30_000,
            })
        )
    );

  const requestCodeCollabReadBlob = (
    machineId: MachineId,
    request: CodeCollabReadBlobRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabReadBlobResponse | CodeCollabV2Error | null> =>
    codeCollabDiffRpcGate(
      async () =>
        await requestCodeCollab(
          machineId,
          {
            machineId,
            workspaceId,
            method: 'code-collab/read-blob',
            params: request,
            ...ownerSessionFields(options),
            timeoutMs: options?.timeoutMs ?? 30_000,
          },
          async (client) =>
            await client.requestCodeCollabReadBlob({
              ...request,
              ownerSessionId: options?.ownerSessionId,
              timeoutMs: options?.timeoutMs ?? 30_000,
            })
        )
    );

  const requestCodeCollabOpenCurrentDiff = (
    machineId: MachineId,
    request: CodeCollabV2OpenCurrentDiffRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV2OpenCurrentDiffResponse | CodeCollabV2Error | null> =>
    codeCollabDiffRpcGate(
      async () =>
        await requestCodeCollab(
          machineId,
          {
            machineId,
            workspaceId,
            method: 'code-collab/open-current-diff',
            params: request,
            ...ownerSessionFields(options),
            timeoutMs: options?.timeoutMs ?? 30_000,
          },
          async (client) =>
            await client.requestCodeCollabOpenCurrentDiff({
              ...request,
              ownerSessionId: options?.ownerSessionId,
              timeoutMs: options?.timeoutMs ?? 30_000,
            })
        )
    );

  const requestCodeCollabOpenAllChangesDiff = (
    machineId: MachineId,
    request: CodeCollabV2OpenAllChangesDiffRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV2OpenAllChangesDiffResponse | CodeCollabV2Error | null> =>
    requestCodeCollab(
      machineId,
      {
        machineId,
        workspaceId,
        method: 'code-collab/open-all-changes-diff',
        params: request,
        ...ownerSessionFields(options),
        timeoutMs: options?.timeoutMs ?? 30_000,
      },
      async (client) =>
        await client.requestCodeCollabOpenAllChangesDiff({
          ...request,
          ownerSessionId: options?.ownerSessionId,
          timeoutMs: options?.timeoutMs ?? 30_000,
        })
    );

  const requestCodeCollabOpenTurnDiff = (
    machineId: MachineId,
    request: CodeCollabV2OpenTurnDiffRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV2OpenTurnDiffResponse | CodeCollabV2Error | null> =>
    codeCollabDiffRpcGate(
      async () =>
        await requestCodeCollab(
          machineId,
          {
            machineId,
            workspaceId,
            method: 'code-collab/open-turn-diff',
            params: request,
            ...ownerSessionFields(options),
            timeoutMs: options?.timeoutMs ?? 30_000,
          },
          async (client) =>
            await client.requestCodeCollabOpenTurnDiff({
              ...request,
              ownerSessionId: options?.ownerSessionId,
              timeoutMs: options?.timeoutMs ?? 30_000,
            })
        )
    );

  const requestCodeCollabInitDirectory = (
    machineId: MachineId,
    request: CodeCollabV2InitDirectoryRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV2InitDirectoryOk | CodeCollabV2Error | null> =>
    requestCodeCollab(
      machineId,
      {
        machineId,
        workspaceId,
        method: 'code-collab/init-directory',
        params: request,
        ...ownerSessionFields(options),
        timeoutMs: options?.timeoutMs ?? 30_000,
      },
      async (client) =>
        await client.requestCodeCollabInitDirectory({
          ...request,
          ownerSessionId: options?.ownerSessionId,
          timeoutMs: options?.timeoutMs ?? 30_000,
        })
    );

  const ON_DEMAND_QUERY_TIMEOUT_MS = 25_000;

  const supportsCodeCollabOnDemandQueries = async (machineId: MachineId): Promise<boolean> =>
    machineSupportsProtocolCapability(
      { protocolCapabilities: await deps.getMachineProtocolCapabilities(machineId) },
      MACHINE_PROTOCOL_CAPABILITIES.codeCollabOnDemandQueries
    );

  type OnDemandCodeCollabCall =
    | {
        readonly method: 'code-collab/search-files';
        readonly params: CodeCollabV2SearchFilesRequest;
      }
    | {
        readonly method: 'code-collab/list-dir';
        readonly params: CodeCollabV2ListDirRequest;
      }
    | {
        readonly method: 'code-collab/check-paths';
        readonly params: CodeCollabV2CheckPathsRequest;
      };

  const requestOnDemandCodeCollab = async <TResult>(
    machineId: MachineId,
    call: OnDemandCodeCollabCall,
    options: CodeCollabRequestOptions | undefined,
    cloudRequest: (
      client: LoroStreamsMachineRpcClient,
      timeoutMs: number
    ) => Promise<TResult | null>
  ): Promise<TResult | CodeCollabV2Error | null> => {
    if (!(await supportsCodeCollabOnDemandQueries(machineId))) return null;
    const timeoutMs = options?.timeoutMs ?? ON_DEMAND_QUERY_TIMEOUT_MS;
    return await requestCodeCollab(
      machineId,
      {
        machineId,
        workspaceId,
        ...call,
        ...ownerSessionFields(options),
        timeoutMs,
      },
      async (client) => await cloudRequest(client, timeoutMs)
    );
  };

  const requestCodeCollabSearchFiles = (
    machineId: MachineId,
    request: CodeCollabV2SearchFilesRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV2SearchFilesOk | CodeCollabV2Error | null> =>
    requestOnDemandCodeCollab(
      machineId,
      { method: 'code-collab/search-files', params: request },
      options,
      async (client, timeoutMs) =>
        await client.requestCodeCollabSearchFiles({
          ...request,
          ownerSessionId: options?.ownerSessionId,
          timeoutMs,
        })
    );

  const requestCodeCollabListDir = (
    machineId: MachineId,
    request: CodeCollabV2ListDirRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV2ListDirOk | CodeCollabV2Error | null> =>
    requestOnDemandCodeCollab(
      machineId,
      { method: 'code-collab/list-dir', params: request },
      options,
      async (client, timeoutMs) =>
        await client.requestCodeCollabListDir({
          ...request,
          ownerSessionId: options?.ownerSessionId,
          timeoutMs,
        })
    );

  const requestCodeCollabCheckPaths = (
    machineId: MachineId,
    request: CodeCollabV2CheckPathsRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV2CheckPathsOk | CodeCollabV2Error | null> =>
    requestOnDemandCodeCollab(
      machineId,
      { method: 'code-collab/check-paths', params: request },
      options,
      async (client, timeoutMs) =>
        await client.requestCodeCollabCheckPaths({
          ...request,
          ownerSessionId: options?.ownerSessionId,
          timeoutMs,
        })
    );

  const requestCodeCollabLspDefinition = (
    machineId: MachineId,
    request: LspRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV2LspUnsupported | CodeCollabV2Error | null> =>
    requestCodeCollab(
      machineId,
      {
        machineId,
        workspaceId,
        method: 'code-collab/lsp-definition',
        params: request,
        ...ownerSessionFields(options),
        timeoutMs: options?.timeoutMs ?? 30_000,
      },
      async (client) =>
        await client.requestCodeCollabLspDefinition({
          ...request,
          ownerSessionId: options?.ownerSessionId,
          timeoutMs: options?.timeoutMs ?? 30_000,
        })
    );

  const requestCodeCollabLspReferences = (
    machineId: MachineId,
    request: LspRequest,
    options?: CodeCollabRequestOptions
  ): Promise<CodeCollabV2LspUnsupported | CodeCollabV2Error | null> =>
    requestCodeCollab(
      machineId,
      {
        machineId,
        workspaceId,
        method: 'code-collab/lsp-references',
        params: request,
        ...ownerSessionFields(options),
        timeoutMs: options?.timeoutMs ?? 30_000,
      },
      async (client) =>
        await client.requestCodeCollabLspReferences({
          ...request,
          ownerSessionId: options?.ownerSessionId,
          timeoutMs: options?.timeoutMs ?? 30_000,
        })
    );

  const requestSessionLiveStatus = async (
    machineId: MachineId,
    sessionId: SessionId,
    options?: { timeoutMs?: number }
  ): Promise<SessionLiveStatusResponse | null> => {
    const failure = (error: string): SessionLiveStatusResponse => ({
      type: 'session/live-status_response',
      machineId,
      sessionId,
      success: false,
      state: 'unknown',
      error,
    });
    try {
      const timeoutMs = options?.timeoutMs ?? 5_000;
      if (await canUseLocalMachineRpc(machineId)) {
        const response = await getLocalMachineRpcSender()?.({
          machineId,
          workspaceId,
          method: 'session/live-status',
          params: { sessionId },
          timeoutMs,
        });
        if (response && !response.ok) return failure(response.error);
        if (response?.ok) return SessionLiveStatusResponseSchema.parse(response.result);
      }
      if (deps.protectedContent) {
        if (!deps.requestEncryptedFeature) {
          return failure('Encrypted session live status is unavailable.');
        }
        const response = await deps.requestEncryptedFeature({
          machineId,
          workspaceId,
          method: 'session/live-status',
          params: { sessionId },
          timeoutMs,
        });
        if (!response.ok) return failure(response.error);
        return SessionLiveStatusResponseSchema.parse(response.result);
      }
      const response = await (
        await getMachineRpcClient(machineId)
      ).requestSessionLiveStatus({
        sessionId,
        timeoutMs,
      });
      if (!response) return failure('Session live status timed out.');
      return SessionLiveStatusResponseSchema.parse(response);
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
  };

  const desktopControlFor = async (machineId: MachineId) =>
    !deps.protectedContent &&
    deps.desktopSessionControl &&
    targetRouter.getPlaneForMachine(machineId) !== 'local' &&
    machineSupportsProtocolCapability(
      { protocolCapabilities: await deps.getMachineProtocolCapabilities(machineId) },
      'verifiedSessionControl'
    )
      ? deps.desktopSessionControl
      : undefined;

  const requestSessionCancel = async (
    machineId: MachineId,
    sessionId: SessionId,
    turnId: string,
    options?: {
      timeoutMs?: number;
      subagentTaskId?: string;
      cancelId?: string;
      pauseInbox?: boolean;
    }
  ): Promise<SessionCancelResponse | null> => {
    try {
      if (
        options?.subagentTaskId &&
        !machineSupportsSubagentCancellation({
          protocolCapabilities: await deps.getMachineProtocolCapabilities(machineId),
        })
      )
        throw new Error('This machine does not support individual subagent cancellation.');
      const requiredLocalControl = deps.isLocalControlMachine?.(machineId) === true;
      if (requiredLocalControl || (await canUseLocalMachineRpc(machineId))) {
        const response = await getLocalMachineRpcSender()?.({
          machineId,
          workspaceId,
          method: 'session/cancel',
          params: {
            sessionId,
            turnId,
            subagentTaskId: options?.subagentTaskId,
            ...(options?.cancelId ? { cancelId: options.cancelId } : {}),
            ...(options?.pauseInbox === undefined ? {} : { pauseInbox: options.pauseInbox }),
          },
          timeoutMs: options?.timeoutMs ?? 2_000,
        });
        if (response && !response.ok) {
          return {
            type: 'session/cancel_response',
            sessionId,
            success: false,
            error: response.error,
          };
        }
        if (response?.ok) return response.result as SessionCancelResponse;
        if (requiredLocalControl || options?.subagentTaskId)
          throw new Error('Local machine RPC is unavailable.');
      }
      const remote = await desktopControlFor(machineId);
      if (remote) {
        const response = await remote({
          machineId,
          workspaceId,
          method: 'session/cancel',
          params: {
            sessionId,
            turnId,
            subagentTaskId: options?.subagentTaskId,
            cancelId: options?.cancelId,
            pauseInbox: options?.pauseInbox,
          },
        });
        if (!response.ok) throw new Error(response.error);
        if (response.result.type !== 'session/cancel_response')
          throw new Error('invalid_session_control');
        return response.result;
      }
      return await (
        await getMachineRpcClient(machineId)
      ).requestSessionCancel({
        sessionId,
        turnId,
        subagentTaskId: options?.subagentTaskId,
        ...(options?.cancelId ? { cancelId: options.cancelId } : {}),
        ...(options?.pauseInbox === undefined ? {} : { pauseInbox: options.pauseInbox }),
        timeoutMs: options?.timeoutMs ?? 2_000,
      });
    } catch (error) {
      return {
        type: 'session/cancel_response',
        sessionId,
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const requestSessionTerminate = async (
    machineId: MachineId,
    sessionId: SessionId,
    options?: { timeoutMs?: number }
  ): Promise<SessionTerminateResponse | null> => {
    try {
      if (await canUseLocalMachineRpc(machineId)) {
        return (await sendLocalMachineRpcRequest({
          machineId,
          workspaceId,
          method: 'session/terminate',
          params: { sessionId },
          timeoutMs: options?.timeoutMs ?? 30_000,
        })) as SessionTerminateResponse | null;
      }
      return await (
        await getMachineRpcClient(machineId)
      ).requestSessionTerminate({
        sessionId,
        timeoutMs: options?.timeoutMs ?? 30_000,
      });
    } catch (error) {
      return {
        type: 'session/terminate_response',
        sessionId,
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const requestSessionDispatchTurn = async (
    machineId: MachineId,
    args: {
      sessionId: SessionId;
      userTurnId: string;
      userId: string;
      timestamp: string;
      inputConfig: SessionTurnInputConfig;
    },
    options?: { timeoutMs?: number }
  ): Promise<SessionDispatchTurnResponse | null> => {
    try {
      const protocolCapabilities = await deps.getMachineProtocolCapabilities(machineId);
      const input = {
        ...args,
        ...(machineSupportsProtocolCapability(
          { protocolCapabilities },
          MACHINE_PROTOCOL_CAPABILITIES.operationInbox
        )
          ? { inputOrigin: 'human' as const }
          : {}),
      };
      if (await canUseLocalMachineRpc(machineId)) {
        const response = await getLocalMachineRpcSender()?.({
          machineId,
          workspaceId,
          method: 'session/dispatch-turn',
          params: input,
          timeoutMs: options?.timeoutMs ?? 15_000,
        });
        if (response && !response.ok) {
          return {
            type: 'session/dispatch-turn_response',
            sessionId: args.sessionId,
            userTurnId: args.userTurnId,
            accepted: false,
            disposition: 'error',
            error: response.error,
          };
        }
        if (response?.ok) return response.result as SessionDispatchTurnResponse;
      }
      return await (
        await getMachineRpcClient(machineId)
      ).requestSessionDispatchTurn({
        ...input,
        timeoutMs: options?.timeoutMs ?? 15_000,
      });
    } catch (error) {
      return {
        type: 'session/dispatch-turn_response',
        sessionId: args.sessionId,
        userTurnId: args.userTurnId,
        accepted: false,
        disposition: 'error',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const requestSessionQueueOperation = async (
    raw: SessionQueueOperation,
    backend: 'loro' | 'roost'
  ) => {
    await deps.waitForContentAdmission?.();
    if (deps.protectedContent) return null;
    const params = SessionQueueOperationSchema.parse(raw);
    if (params.command.action === 'dispatch' && params.command.historyBackend !== backend)
      return null;
    const machineId = params.machineId as MachineId;
    if (await canUseLocalMachineRpc(machineId)) {
      const response = await getLocalMachineRpcSender()?.({
        machineId,
        workspaceId,
        method: 'session/queue-operation',
        params,
        timeoutMs: 15_000,
      });
      return response?.ok
        ? matchedSessionQueueResponse(response.result, workspaceId, backend, params)
        : null;
    }
    if (deps.isLocalControlMachine?.(machineId)) return null;
    return (await getMachineRpcClient(machineId)).requestSessionQueueOperation(params, backend);
  };

  const requestSessionSteer = async (
    machineId: MachineId,
    args: {
      sessionId: SessionId;
      expectedTurnId: string;
      userTurnId: string;
      userId: string;
      timestamp: string;
      inputConfig: SessionTurnInputConfig;
    },
    options?: { timeoutMs?: number }
  ): Promise<SessionSteerResponse | null> => {
    try {
      if (await canUseLocalMachineRpc(machineId)) {
        const response = await getLocalMachineRpcSender()?.({
          machineId,
          workspaceId,
          method: 'session/steer',
          params: args,
          timeoutMs: options?.timeoutMs ?? 5_000,
        });
        if (response && !response.ok) {
          return {
            type: 'session/steer_response',
            sessionId: args.sessionId,
            userTurnId: args.userTurnId,
            applied: false,
            disposition: 'error',
            error: response.error,
          };
        }
        if (response?.ok) return response.result as SessionSteerResponse;
      }
      const remote = await desktopControlFor(machineId);
      if (remote) {
        const response = await remote({
          machineId,
          workspaceId,
          method: 'session/steer',
          params: args,
        });
        if (!response.ok) throw new Error(response.error);
        if (response.result.type !== 'session/steer_response')
          throw new Error('invalid_session_control');
        return response.result;
      }
      if (deps.protectedContent && !deps.requestEncryptedFeature)
        return {
          type: 'session/steer_response',
          sessionId: args.sessionId,
          userTurnId: args.userTurnId,
          applied: false,
          disposition: 'unsupported',
          error: 'This machine cannot receive an encrypted steer.',
        };
      return await (
        await getMachineRpcClient(machineId)
      ).requestSessionSteer({
        ...args,
        timeoutMs: options?.timeoutMs ?? 5_000,
      });
    } catch (error) {
      return {
        type: 'session/steer_response',
        sessionId: args.sessionId,
        userTurnId: args.userTurnId,
        applied: false,
        disposition: 'error',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const requestSessionGoal = async (
    machineId: MachineId,
    args: {
      sessionId: SessionId;
      action: SessionGoalAction;
      objective?: string;
      userId: string;
    },
    options?: { timeoutMs?: number }
  ): Promise<SessionGoalResponse | null> => {
    const failure = (error: string): SessionGoalResponse => ({
      type: 'session/goal_response',
      sessionId: args.sessionId,
      action: args.action,
      accepted: false,
      disposition: 'error',
      error,
    });
    try {
      if (await canUseLocalMachineRpc(machineId)) {
        const response = await getLocalMachineRpcSender()?.({
          machineId,
          workspaceId,
          method: 'session/goal',
          params: args,
          timeoutMs: options?.timeoutMs ?? 10_000,
        });
        if (response && !response.ok) {
          return failure(response.error);
        }
        if (response?.ok) return response.result as SessionGoalResponse;
      }
      return await (
        await getMachineRpcClient(machineId)
      ).requestSessionGoal({
        ...args,
        timeoutMs: options?.timeoutMs ?? 10_000,
      });
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
  };

  const requestSessionControlRpc = async <
    TMethod extends 'session/fork' | 'session/generate-title' | 'session/edit-and-resend',
    TParams,
    TResponse,
  >(config: {
    machineId: MachineId;
    method: TMethod;
    params: TParams;
    timeoutMs: number;
    checkRemoteCapabilities?: (
      capabilities: Awaited<ReturnType<typeof deps.getMachineProtocolCapabilities>>
    ) => TResponse | null;
    checkEncryptedCapabilities?: (
      capabilities: Awaited<ReturnType<typeof deps.getMachineProtocolCapabilities>>
    ) => TResponse | null;
    encryptedErrorToFailure: (response: { code?: string; error: string }) => TResponse;
    cloudCall: (
      client: Awaited<ReturnType<typeof getMachineRpcClient>>,
      timeoutMs: number
    ) => Promise<TResponse | null>;
    internalError: (message: string) => TResponse;
  }): Promise<TResponse | null> => {
    const { machineId, method, params, timeoutMs } = config;
    try {
      if (await canUseLocalMachineRpc(machineId)) {
        const response = await getLocalMachineRpcSender()?.({
          machineId,
          workspaceId,
          method,
          params,
          timeoutMs,
        } as Parameters<NonNullable<ReturnType<typeof getLocalMachineRpcSender>>>[0]);
        if (response && !response.ok) return config.internalError(response.error);
        if (response?.ok) return response.result as TResponse;
      }

      if (config.checkRemoteCapabilities) {
        const rejection = config.checkRemoteCapabilities(
          await deps.getMachineProtocolCapabilities(machineId)
        );
        if (rejection) return rejection;
      }

      if (deps.protectedContent) {
        if (!deps.requestEncryptedFeature) throw new Error('e2ee_feature_unavailable');
        if (config.checkEncryptedCapabilities) {
          const rejection = config.checkEncryptedCapabilities(
            await deps.getMachineProtocolCapabilities(machineId)
          );
          if (rejection) return rejection;
        }
        const response = await deps.requestEncryptedFeature({
          machineId,
          workspaceId,
          method,
          params,
          timeoutMs,
        } as Parameters<NonNullable<typeof deps.requestEncryptedFeature>>[0]);
        if (!response.ok) return config.encryptedErrorToFailure(response);
        return response.result as TResponse;
      }

      return await config.cloudCall(await getMachineRpcClient(machineId), timeoutMs);
    } catch (error) {
      return config.internalError(error instanceof Error ? error.message : String(error));
    }
  };

  const requestSessionFork = (
    machineId: MachineId,
    args: SessionForkSpec,
    options?: { timeoutMs?: number }
  ): Promise<SessionForkResponse | null> =>
    requestSessionControlRpc({
      machineId,
      method: 'session/fork',
      params: args,
      timeoutMs:
        options?.timeoutMs ?? (args.targetContext?.kind === 'new-worktree' ? 15_000 : 120_000),
      // Encrypted content never opens ordinary Machine RPC: the fork is a signed write that
      // the machine authorizes like a send (owner, or a member it is shared with).
      checkEncryptedCapabilities: (capabilities) =>
        (capabilities?.[MACHINE_PROTOCOL_CAPABILITIES.e2eeSessionFork] ?? 0) <
        E2EE_SESSION_FORK_PROTOCOL_VERSION
          ? sessionForkFailure(
              args,
              'FORK_UNAVAILABLE',
              'Update Lody on this machine to fork conversations in an encrypted workspace.'
            )
          : null,
      encryptedErrorToFailure: (response) =>
        sessionForkFailure(
          args,
          response.code === 'e2ee_machine_not_shared' ? 'MACHINE_ACCESS_DENIED' : 'INTERNAL_ERROR',
          response.error
        ),
      cloudCall: (client, timeoutMs) => client.requestSessionFork({ ...args, timeoutMs }),
      internalError: (message) => sessionForkFailure(args, 'INTERNAL_ERROR', message),
    });

  const requestSessionGenerateTitle = (
    machineId: MachineId,
    args: SessionGenerateTitleSpec,
    options?: { timeoutMs?: number }
  ): Promise<SessionGenerateTitleResponse | null> =>
    requestSessionControlRpc({
      machineId,
      method: 'session/generate-title',
      params: args,
      timeoutMs: options?.timeoutMs ?? 60_000,
      checkRemoteCapabilities: (protocolCapabilities) =>
        !machineSupportsSessionTitleRegeneration({ protocolCapabilities })
          ? sessionGenerateTitleFailure(
              args.sessionId,
              'UNSUPPORTED',
              'Update Lody on this machine to generate session titles from conversation history.'
            )
          : null,
      encryptedErrorToFailure: (response) =>
        sessionGenerateTitleFailure(
          args.sessionId,
          response.code === 'e2ee_machine_not_shared' ? 'MACHINE_ACCESS_DENIED' : 'INTERNAL_ERROR',
          response.error
        ),
      cloudCall: (client, timeoutMs) => client.requestSessionGenerateTitle({ ...args, timeoutMs }),
      internalError: (message) =>
        sessionGenerateTitleFailure(args.sessionId, 'INTERNAL_ERROR', message),
    });

  const requestSessionEditAndResend = (
    machineId: MachineId,
    args: SessionEditAndResendSpec,
    options?: { timeoutMs?: number }
  ): Promise<SessionEditAndResendResponse | null> =>
    requestSessionControlRpc({
      machineId,
      method: 'session/edit-and-resend',
      params: args,
      timeoutMs: options?.timeoutMs ?? 120_000,
      // Encrypted content never opens ordinary Machine RPC: the edit is a signed owned write.
      checkEncryptedCapabilities: (capabilities) =>
        (capabilities?.[MACHINE_PROTOCOL_CAPABILITIES.e2eeSessionEditAndResend] ?? 0) <
        E2EE_SESSION_EDIT_AND_RESEND_PROTOCOL_VERSION
          ? sessionEditAndResendFailure(
              args,
              'INTERNAL_ERROR',
              'Update Lody on this machine to edit and resend in an encrypted workspace.'
            )
          : null,
      encryptedErrorToFailure: (response) =>
        sessionEditAndResendFailure(args, 'INTERNAL_ERROR', response.error),
      cloudCall: (client, timeoutMs) => client.requestSessionEditAndResend({ ...args, timeoutMs }),
      internalError: (message) => sessionEditAndResendFailure(args, 'INTERNAL_ERROR', message),
    });

  const assertProtectedPreviewControl = () => {
    if (!deps.protectedContent) return;
    if (!deps.requestEncryptedFeature)
      throw new Error(workspaceFeatureUnavailableMessage('remote-preview'));
    if (deps.protectedCodeCollabRole?.() !== 'write')
      throw new Error(protectedPreviewControlDeniedMessage());
  };

  const previewRuntimeNonceByMachine = new Map<MachineId, string>();
  const previewRuntimeNonceInFlight = new Map<MachineId, Promise<string>>();

  const getPreviewRuntimeNonce = async (
    machineId: MachineId,
    options?: { forceRefresh?: boolean }
  ): Promise<{ runtimeNonce: string; fromCache: boolean }> => {
    if (!options?.forceRefresh) {
      const cached = previewRuntimeNonceByMachine.get(machineId);
      if (cached) return { runtimeNonce: cached, fromCache: true };
    } else {
      previewRuntimeNonceByMachine.delete(machineId);
    }
    let inFlight = previewRuntimeNonceInFlight.get(machineId);
    if (!inFlight) {
      inFlight = (async () => {
        const status = await (
          await getMachineRpcClient(machineId)
        ).requestPreviewControl({ timeoutMs: 15_000 });
        if (!status) {
          throw new Error('The machine did not respond to preview control authorization in time.');
        }
        if (!status.success || !status.runtimeNonce) {
          throw new Error(
            status.error ?? 'The machine did not provide preview control authorization.'
          );
        }
        previewRuntimeNonceByMachine.set(machineId, status.runtimeNonce);
        return status.runtimeNonce;
      })().finally(() => {
        if (previewRuntimeNonceInFlight.get(machineId) === inFlight) {
          previewRuntimeNonceInFlight.delete(machineId);
        }
      });
      previewRuntimeNonceInFlight.set(machineId, inFlight);
    }
    return { runtimeNonce: await inFlight, fromCache: false };
  };

  const isPreviewRuntimeChanged = (
    response: { success?: boolean; message?: string; error?: string } | null | undefined
  ): boolean =>
    Boolean(
      response &&
      response.success === false &&
      (response.message?.includes('Preview runtime changed') ||
        response.error?.includes('Preview runtime changed'))
    );

  const previewProof = async (
    machineId: MachineId,
    sessionId: SessionId,
    requesterUserId: string,
    operation: PreviewControlOperation,
    options?: { forceRefresh?: boolean }
  ) => {
    if (
      !machineSupportsPreviewControlProtocol({
        protocolCapabilities: await deps.getMachineProtocolCapabilities(machineId),
      })
    ) {
      throw new Error('Update this machine to manage remote previews.');
    }
    const { runtimeNonce, fromCache } = await getPreviewRuntimeNonce(machineId, options);
    const proof = await mintPreviewControlProof(
      {
        workspaceId,
        machineId,
        sessionId,
        requesterUserId,
        operation,
        runtimeNonce,
        requestId: crypto.randomUUID(),
      },
      deps.getSessionToken?.() ?? null
    );
    return { proof, fromCache };
  };

  const runWithPreviewProof = async <
    TResponse extends { success?: boolean; message?: string; error?: string } | null,
  >(
    machineId: MachineId,
    sessionId: SessionId,
    requesterUserId: string,
    operation: PreviewControlOperation,
    execute: (proof: Awaited<ReturnType<typeof mintPreviewControlProof>>) => Promise<TResponse>
  ): Promise<TResponse> => {
    const first = await previewProof(machineId, sessionId, requesterUserId, operation);
    const response = await execute(first.proof);
    if (!first.fromCache || !isPreviewRuntimeChanged(response)) return response;
    previewRuntimeNonceByMachine.delete(machineId);
    const refreshed = await previewProof(machineId, sessionId, requesterUserId, operation, {
      forceRefresh: true,
    });
    return await execute(refreshed.proof);
  };

  const automationRuntimeNonceByMachine = new Map<MachineId, string>();

  const requestSessionAutomationControl = async (
    machineId: MachineId,
    sessionId: SessionId,
    requesterUserId: string,
    operation: RemoteAutomationOperation
  ): Promise<RemoteAutomationResult> => {
    if (deps.protectedContent) {
      throw new Error('Remote automation control is not supported in encrypted workspaces.');
    }
    if ((await resolveMachineTargetPlane(machineId)) === 'local')
      throw new Error('Remote automation control cannot target the local machine.');
    if (
      !machineSupportsProtocolCapability(
        { protocolCapabilities: await deps.getMachineProtocolCapabilities(machineId) },
        MACHINE_PROTOCOL_CAPABILITIES.remoteAutomationControl,
        1
      )
    )
      throw new Error('This machine does not support remote automation control.');
    const mint = getAutomationProofIssuer();
    const token = deps.getSessionToken?.();
    if (!mint || !token) throw new Error('Remote automation authorization is unavailable.');
    const client = await getMachineRpcClient(machineId);
    const getRuntimeNonce = async (
      forceRefresh = false
    ): Promise<{ nonce: string; fromCache: boolean }> => {
      if (!forceRefresh) {
        const cached = automationRuntimeNonceByMachine.get(machineId);
        if (cached) return { nonce: cached, fromCache: true };
      }
      const handshake = await client.requestAutomationControlHandshake();
      if (!handshake?.success) throw new Error('Remote automation owner is unavailable.');
      automationRuntimeNonceByMachine.set(machineId, handshake.runtimeNonce);
      return { nonce: handshake.runtimeNonce, fromCache: false };
    };
    let runtime = await getRuntimeNonce();
    let current = operation;
    const waits: Extract<RemoteAutomationResult, { type: 'list' }>['waits'] = [];
    await requireMachineRpcSecret(machineId);
    while (true) {
      const sendOnce = async (nonce: string) => {
        const responseRecipient = await createRpcSecretRecipient();
        try {
          const intent = {
            workspaceId,
            machineId,
            sessionId,
            requesterUserId,
            operation: sessionControlProofOperation(current),
            runtimeNonce: nonce,
            requestId: crypto.randomUUID(),
            responseKey: responseRecipient.publicKey,
          };
          const proof = await mint(intent, token);
          return await client.requestSessionAutomationControl({
            sessionId,
            ownerSessionId: sessionId,
            requesterUserId,
            operation: current,
            proof,
            responseRecipient,
          });
        } finally {
          responseRecipient.dispose();
        }
      };
      let response = await sendOnce(runtime.nonce);
      if (runtime.fromCache && (!response || !response.success)) {
        automationRuntimeNonceByMachine.delete(machineId);
        runtime = await getRuntimeNonce(true);
        response = await sendOnce(runtime.nonce);
      }
      if (!response) throw new Error('Remote automation control outcome is unknown.');
      if (!response.success) throw new Error(response.error);
      if (response.sessionId !== sessionId) throw new Error('Remote automation Session mismatch.');
      if (current.type !== 'list' || response.result.type !== 'list') return response.result;
      waits.push(...response.result.waits);
      if (!response.result.next) return { type: 'list', waits };
      current = { type: 'list', after: response.result.next };
    }
  };

  const requestSessionInteractions = async (
    machineId: MachineId,
    sessionId: SessionId,
    requesterUserId: string,
    command: InteractionCommand
  ): Promise<InteractionResult> => {
    await deps.waitForContentAdmission?.();
    const target = { machineId, workspaceId, timeoutMs: 10_000 };
    const request: LocalMachineRpcRequest =
      command.action === 'list'
        ? { ...target, method: 'session/list-interactions', params: { sessionId } }
        : command.action === 'hold'
          ? {
              ...target,
              method: 'session/hold-interaction',
              params: { sessionId, hold: command.hold },
            }
          : {
              ...target,
              method: 'session/respond-interaction',
              params: { sessionId, reply: command.reply },
            };
    let raw: unknown;
    const local = await canUseLocalMachineRpc(machineId);
    if (local || deps.protectedContent) {
      const response = local
        ? await getLocalMachineRpcSender()?.(request)
        : await deps.requestEncryptedFeature?.(request);
      if (!response?.ok) throw new Error(response?.error ?? 'Interaction owner unavailable');
      raw = response.result;
    } else {
      const response = await requestSessionAutomationControl(
        machineId,
        sessionId,
        requesterUserId,
        {
          type: 'interactions',
          commandJson: JSON.stringify(command),
        }
      );
      if (response.type !== 'interactions') throw new Error('Unexpected interaction response');
      raw = response.result;
    }
    const result = InteractionResultSchema.parse(raw);
    if (
      result.sessionId !== sessionId ||
      (command.action === 'list'
        ? result.type !== 'session/list-interactions_response'
        : command.action === 'hold'
          ? result.type !== 'session/hold-interaction_response' ||
            result.interactionId !== command.hold.interactionId
          : result.type !== 'session/respond-interaction_response' ||
            result.responseId !== command.reply.responseId)
    ) {
      throw new Error('Interaction response target mismatch');
    }
    return result;
  };

  const requestSessionPreviewCreate = async (
    machineId: MachineId,
    sessionId: SessionId,
    requestedByUserId: string,
    target: PreviewTarget,
    approval: PreviewTargetApproval,
    options?: { restart?: boolean; timeoutMs?: number }
  ): Promise<SessionPreviewCreateResponse | null> => {
    try {
      await waitForMachineRoute(machineId);
      if (
        deps.isLocalControlMachine?.(machineId) ||
        targetRouter.getPlaneForMachine(machineId) === 'local'
      ) {
        const response = await getLocalMachineRpcSender()?.({
          method: 'session/preview-create',
          machineId,
          workspaceId,
          params: { sessionId, requestedByUserId, target, approval, restart: options?.restart },
          timeoutMs: options?.timeoutMs ?? DEFAULT_PREVIEW_CREATE_TIMEOUT_MS,
        });
        if (!response) throw new Error('Local preview control is unavailable.');
        if (!response.ok) throw new Error(response.error);
        return response.result as SessionPreviewCreateResponse;
      }
      assertProtectedPreviewControl();
      if (deps.requestEncryptedFeature) {
        const response = await deps.requestEncryptedFeature({
          machineId,
          workspaceId,
          method: 'session/preview-create',
          params: { sessionId, requestedByUserId, target, approval, restart: options?.restart },
          timeoutMs: options?.timeoutMs ?? 30_000,
        });
        if (!response.ok) throw new Error(response.error);
        return response.result as SessionPreviewCreateResponse;
      }
      const capabilities = {
        protocolCapabilities: await deps.getMachineProtocolCapabilities(machineId),
      };
      if (machineSupportsDirectWebPreviewControl(capabilities)) {
        return await (
          await getMachineRpcClient(machineId)
        ).requestSessionPreviewCreate({
          sessionId,
          requestedByUserId,
          target,
          approval,
          restart: options?.restart,
          timeoutMs: options?.timeoutMs ?? DEFAULT_PREVIEW_CREATE_TIMEOUT_MS,
        });
      }
      return await runWithPreviewProof(
        machineId,
        sessionId,
        requestedByUserId,
        {
          action: 'create',
          target,
          restart: options?.restart ?? false,
        },
        async (proof) =>
          await (
            await getMachineRpcClient(machineId)
          ).requestSessionPreviewCreate({
            sessionId,
            requestedByUserId,
            proof,
            target,
            approval,
            restart: options?.restart,
            timeoutMs: options?.timeoutMs ?? DEFAULT_PREVIEW_CREATE_TIMEOUT_MS,
          })
      );
    } catch (error) {
      return {
        type: 'session/preview-create_response',
        sessionId,
        success: false,
        error: 'internal_error',
        message: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const requestSessionPreviewEndpointAcquire = async (
    machineId: MachineId,
    sessionId: SessionId,
    requestedByUserId: string,
    target: PreviewTarget,
    options?: { timeoutMs?: number }
  ): Promise<SessionPreviewEndpointAcquireResponse | null> => {
    try {
      if (!(await canUseLocalMachineRpc(machineId))) {
        return {
          type: 'session/preview-endpoint-acquire_response',
          sessionId,
          success: false,
          error: 'session_mismatch',
          message: 'Local preview endpoints are only available on this machine.',
        };
      }
      const response = await getLocalMachineRpcSender()?.({
        machineId,
        workspaceId,
        method: 'session/preview-endpoint-acquire',
        params: { sessionId, requestedByUserId, target },
        timeoutMs: options?.timeoutMs ?? 10_000,
      });
      if (!response) {
        return {
          type: 'session/preview-endpoint-acquire_response',
          sessionId,
          success: false,
          error: 'internal_error',
          message: 'Local Machine RPC is not available.',
        };
      }
      if (!response.ok) {
        return {
          type: 'session/preview-endpoint-acquire_response',
          sessionId,
          success: false,
          error: 'internal_error',
          message: response.error,
        };
      }
      return response.result as SessionPreviewEndpointAcquireResponse;
    } catch (error) {
      return {
        type: 'session/preview-endpoint-acquire_response',
        sessionId,
        success: false,
        error: 'internal_error',
        message: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const requestSessionPreviewEndpointRelease = async (
    machineId: MachineId,
    sessionId: SessionId,
    endpointId: string,
    options?: { timeoutMs?: number }
  ): Promise<SessionPreviewEndpointReleaseResponse | null> => {
    try {
      if (!(await canUseLocalMachineRpc(machineId))) {
        return {
          type: 'session/preview-endpoint-release_response',
          sessionId,
          endpointId,
          success: false,
          error: 'session_mismatch',
          message: 'Local preview endpoints are only available on this machine.',
        };
      }
      const response = await getLocalMachineRpcSender()?.({
        machineId,
        workspaceId,
        method: 'session/preview-endpoint-release',
        params: { sessionId, endpointId },
        timeoutMs: options?.timeoutMs ?? 5_000,
      });
      if (!response) {
        return {
          type: 'session/preview-endpoint-release_response',
          sessionId,
          endpointId,
          success: false,
          error: 'internal_error',
          message: 'Local Machine RPC is not available.',
        };
      }
      if (!response.ok) {
        return {
          type: 'session/preview-endpoint-release_response',
          sessionId,
          endpointId,
          success: false,
          error: 'internal_error',
          message: response.error,
        };
      }
      return response.result as SessionPreviewEndpointReleaseResponse;
    } catch (error) {
      return {
        type: 'session/preview-endpoint-release_response',
        sessionId,
        endpointId,
        success: false,
        error: 'internal_error',
        message: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const requestSessionPreviewStatus = async (
    machineId: MachineId,
    sessionId: SessionId,
    requestedByUserId: string,
    options?: { renewEndpointId?: string; timeoutMs?: number }
  ): Promise<SessionPreviewStatusResponse | null> => {
    try {
      await waitForMachineRoute(machineId);
      if (
        deps.isLocalControlMachine?.(machineId) ||
        targetRouter.getPlaneForMachine(machineId) === 'local'
      ) {
        const response = await getLocalMachineRpcSender()?.({
          method: 'session/preview-status',
          machineId,
          workspaceId,
          params: { sessionId, requestedByUserId, renewEndpointId: options?.renewEndpointId },
          timeoutMs: options?.timeoutMs ?? 15_000,
        });
        if (!response) throw new Error('Local preview control is unavailable.');
        if (!response.ok) throw new Error(response.error);
        return response.result as SessionPreviewStatusResponse;
      }
      assertProtectedPreviewControl();
      if (deps.requestEncryptedFeature) {
        const response = await deps.requestEncryptedFeature({
          machineId,
          workspaceId,
          method: 'session/preview-status',
          params: { sessionId, requestedByUserId, renewEndpointId: options?.renewEndpointId },
          timeoutMs: options?.timeoutMs ?? 30_000,
        });
        if (!response.ok) throw new Error(response.error);
        return response.result as SessionPreviewStatusResponse;
      }
      const capabilities = {
        protocolCapabilities: await deps.getMachineProtocolCapabilities(machineId),
      };
      if (machineSupportsDirectWebPreviewControl(capabilities)) {
        return await (
          await getMachineRpcClient(machineId)
        ).requestSessionPreviewStatus({
          sessionId,
          requestedByUserId,
          ...options,
        });
      }
      return await runWithPreviewProof(
        machineId,
        sessionId,
        requestedByUserId,
        {
          action: 'status',
          renewEndpointId: options?.renewEndpointId,
        },
        async (proof) =>
          await (
            await getMachineRpcClient(machineId)
          ).requestSessionPreviewStatus({
            sessionId,
            requestedByUserId,
            ...options,
            proof,
          })
      );
    } catch (error) {
      return {
        type: 'session/preview-status_response',
        sessionId,
        success: false,
        error: 'internal_error',
        message: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const iosSimulatorFailure = (
    sessionId: SessionId,
    error: NonNullable<IosSimulatorResponse['error']>,
    message: string
  ): IosSimulatorResponse => ({
    type: 'ios-simulator/control_response',
    sessionId,
    success: false,
    error,
    message,
  });

  /**
   * One authenticated Machine RPC for every simulator command. The local plane
   * goes straight to this machine's daemon and never touches the cloud; encrypted
   * remote plane uses signed feature RPC; ordinary remote control uses a preview proof.
   */
  const requestIosSimulatorControl = async ({
    machineId,
    sessionId,
    requestedByUserId,
    command,
    timeoutMs = 15_000,
  }: {
    machineId: MachineId;
    sessionId: SessionId;
    requestedByUserId: string;
    command: IosSimulatorCommand;
    timeoutMs?: number;
  }): Promise<IosSimulatorResponse> => {
    try {
      await waitForMachineRoute(machineId);
      if (targetRouter.getPlaneForMachine(machineId) === 'local') {
        const response = await getLocalMachineRpcSender()?.({
          method: 'ios-simulator/control',
          machineId,
          workspaceId,
          params: { sessionId, requestedByUserId, command },
          timeoutMs,
        });
        if (!response) throw new Error('Local simulator control is unavailable.');
        if (!response.ok) throw new Error(response.error);
        return IosSimulatorResponseSchema.parse(response.result);
      }
      if (
        !machineSupportsIosSimulatorProtocol({
          protocolCapabilities: await deps.getMachineProtocolCapabilities(machineId),
        })
      ) {
        return iosSimulatorFailure(
          sessionId,
          'unsupported',
          'Update Lody on this machine to preview simulators.'
        );
      }
      assertProtectedPreviewControl();
      if (deps.requestEncryptedFeature) {
        const response = await deps.requestEncryptedFeature({
          machineId,
          workspaceId,
          method: 'ios-simulator/control',
          params: { sessionId, requestedByUserId, command },
          timeoutMs,
        });
        if (!response.ok) throw new Error(response.error);
        const result = IosSimulatorResponseSchema.parse(response.result);
        if (result.sessionId !== sessionId) throw new Error('Simulator Session mismatch.');
        return result;
      }
      await requireMachineRpcSecret(machineId);
      const responseRecipient = await createRpcSecretRecipient();
      let response: Awaited<ReturnType<LoroStreamsMachineRpcClient['requestIosSimulatorControl']>>;
      try {
        response = await runWithPreviewProof(
          machineId,
          sessionId,
          requestedByUserId,
          {
            action: 'ios-simulator',
            command,
            responseKey: responseRecipient.publicKey,
          },
          async (proof) =>
            await (
              await getMachineRpcClient(machineId)
            ).requestIosSimulatorControl({
              sessionId,
              requestedByUserId,
              command,
              responseRecipient,
              proof,
              timeoutMs,
            })
        );
      } finally {
        responseRecipient.dispose();
      }
      return response ?? iosSimulatorFailure(sessionId, 'failed', 'The machine did not answer.');
    } catch (error) {
      return iosSimulatorFailure(
        sessionId,
        'failed',
        error instanceof Error ? error.message : String(error)
      );
    }
  };

  const androidEmulatorFailure = (
    sessionId: SessionId,
    error: NonNullable<AndroidEmulatorResponse['error']>,
    message: string
  ): AndroidEmulatorResponse => ({
    type: 'android-emulator/control_response',
    sessionId,
    success: false,
    error,
    message,
  });

  /**
   * One authenticated Machine RPC for every simulator command. The local plane
   * goes straight to this machine's daemon and never touches the cloud; encrypted
   * remote plane uses signed feature RPC; ordinary remote control uses a preview proof.
   */
  const requestAndroidEmulatorControl = async ({
    machineId,
    sessionId,
    requestedByUserId,
    command,
    timeoutMs = 15_000,
  }: {
    machineId: MachineId;
    sessionId: SessionId;
    requestedByUserId: string;
    command: AndroidEmulatorCommand;
    timeoutMs?: number;
  }): Promise<AndroidEmulatorResponse> => {
    try {
      await waitForMachineRoute(machineId);
      if (targetRouter.getPlaneForMachine(machineId) === 'local') {
        const response = await getLocalMachineRpcSender()?.({
          method: 'android-emulator/control',
          machineId,
          workspaceId,
          params: { sessionId, requestedByUserId, command },
          timeoutMs,
        });
        if (!response) throw new Error('Local simulator control is unavailable.');
        if (!response.ok) throw new Error(response.error);
        return AndroidEmulatorResponseSchema.parse(response.result);
      }
      if (
        !machineSupportsAndroidEmulatorProtocol({
          protocolCapabilities: await deps.getMachineProtocolCapabilities(machineId),
        })
      ) {
        return androidEmulatorFailure(
          sessionId,
          'unsupported',
          'Update Lody on this machine to preview simulators.'
        );
      }
      assertProtectedPreviewControl();
      if (deps.requestEncryptedFeature) {
        const response = await deps.requestEncryptedFeature({
          machineId,
          workspaceId,
          method: 'android-emulator/control',
          params: { sessionId, requestedByUserId, command },
          timeoutMs,
        });
        if (!response.ok) throw new Error(response.error);
        const result = AndroidEmulatorResponseSchema.parse(response.result);
        if (result.sessionId !== sessionId) throw new Error('Simulator Session mismatch.');
        return result;
      }
      await requireMachineRpcSecret(machineId);
      const responseRecipient = await createRpcSecretRecipient();
      let response: Awaited<
        ReturnType<LoroStreamsMachineRpcClient['requestAndroidEmulatorControl']>
      >;
      try {
        response = await runWithPreviewProof(
          machineId,
          sessionId,
          requestedByUserId,
          {
            action: 'android-emulator',
            command,
            responseKey: responseRecipient.publicKey,
          },
          async (proof) =>
            await (
              await getMachineRpcClient(machineId)
            ).requestAndroidEmulatorControl({
              sessionId,
              requestedByUserId,
              command,
              responseRecipient,
              proof,
              timeoutMs,
            })
        );
      } finally {
        responseRecipient.dispose();
      }
      return response ?? androidEmulatorFailure(sessionId, 'failed', 'The machine did not answer.');
    } catch (error) {
      return androidEmulatorFailure(
        sessionId,
        'failed',
        error instanceof Error ? error.message : String(error)
      );
    }
  };

  const requestSessionPreviewRevoke = async (
    machineId: MachineId,
    sessionId: SessionId,
    requestedByUserId: string,
    options?: { reason?: string; stopProcess?: boolean; timeoutMs?: number }
  ): Promise<SessionPreviewRevokeResponse | null> => {
    const stopProcess = options?.stopProcess === true ? true : undefined;
    try {
      await waitForMachineRoute(machineId);
      if (
        deps.isLocalControlMachine?.(machineId) ||
        targetRouter.getPlaneForMachine(machineId) === 'local'
      ) {
        const response = await getLocalMachineRpcSender()?.({
          method: 'session/preview-revoke',
          machineId,
          workspaceId,
          params: {
            sessionId,
            requestedByUserId,
            reason: options?.reason,
            ...(stopProcess ? { stopProcess: true } : {}),
          },
          timeoutMs: options?.timeoutMs ?? 15_000,
        });
        if (!response) throw new Error('Local preview control is unavailable.');
        if (!response.ok) throw new Error(response.error);
        return response.result as SessionPreviewRevokeResponse;
      }
      assertProtectedPreviewControl();
      if (deps.requestEncryptedFeature) {
        const response = await deps.requestEncryptedFeature({
          machineId,
          workspaceId,
          method: 'session/preview-revoke',
          params: {
            sessionId,
            requestedByUserId,
            reason: options?.reason,
            ...(stopProcess ? { stopProcess: true } : {}),
          },
          timeoutMs: options?.timeoutMs ?? 30_000,
        });
        if (!response.ok) throw new Error(response.error);
        return response.result as SessionPreviewRevokeResponse;
      }
      const capabilities = {
        protocolCapabilities: await deps.getMachineProtocolCapabilities(machineId),
      };
      if (!stopProcess && machineSupportsDirectWebPreviewControl(capabilities)) {
        return await (
          await getMachineRpcClient(machineId)
        ).requestSessionPreviewRevoke({
          sessionId,
          requestedByUserId,
          reason: options?.reason,
          timeoutMs: options?.timeoutMs ?? 30_000,
        });
      }
      return await runWithPreviewProof(
        machineId,
        sessionId,
        requestedByUserId,
        {
          action: 'revoke',
          ...(stopProcess ? { stopProcess: true } : {}),
        },
        async (proof) =>
          await (
            await getMachineRpcClient(machineId)
          ).requestSessionPreviewRevoke({
            sessionId,
            requestedByUserId,
            proof,
            reason: options?.reason,
            ...(stopProcess ? { stopProcess: true } : {}),
            timeoutMs: options?.timeoutMs ?? 30_000,
          })
      );
    } catch (error) {
      return {
        type: 'session/preview-revoke_response',
        sessionId,
        success: false,
        error: 'internal_error',
        message: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const requestLocalProjectGitState = async (
    machineId: MachineId,
    localProjectId: LocalProjectId,
    requestedByUserId: string,
    options?: { timeoutMs?: number }
  ): Promise<LocalProjectGitStateRpcResponse | null> => {
    try {
      await waitForMachineRoute(machineId);
      if (
        window.__LODY_ELECTRON__ &&
        getIpcServices() &&
        targetRouter.getPlaneForMachine(machineId) === 'local'
      ) {
        const state = await getIpcServices()!.localProjects.getGitState(
          workspaceId,
          localProjectId
        );
        if ('error' in state) {
          return {
            type: 'local-project/git-state_response',
            machineId,
            workspaceId,
            localProjectId,
            success: false,
            error: 'internal_error',
            message: state.error,
          };
        }
        return {
          type: 'local-project/git-state_response',
          machineId,
          workspaceId,
          localProjectId,
          success: true,
          state,
          observedAtMs: getServerNow(),
        };
      }
      return await (
        await getMachineRpcClient(machineId)
      ).requestLocalProjectGitState({
        localProjectId,
        requestedByUserId,
        timeoutMs: options?.timeoutMs ?? 30_000,
      });
    } catch (error) {
      return {
        type: 'local-project/git-state_response',
        machineId,
        workspaceId,
        localProjectId,
        success: false,
        error: 'internal_error',
        message: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const projectGitStateToBranchListResult = (
    state: import('@lody/shared').LocalProjectGitState,
    options?: { query?: string; limit?: number; cursor?: string }
  ): LocalProjectBranchListResult => {
    if (!state.git) return { git: false };
    const pinnedBranches: string[] = [];
    for (const pinned of [state.defaultBranch, state.currentBranch]) {
      if (pinned && !pinnedBranches.includes(pinned)) pinnedBranches.push(pinned);
    }
    const ordered = [
      ...pinnedBranches,
      ...state.branches.filter((branch) => !pinnedBranches.includes(branch)),
    ];
    const query = options?.query?.trim().toLowerCase() ?? '';
    const filtered = query
      ? ordered.filter((branch) => branch.toLowerCase().includes(query))
      : ordered;
    const limit = Math.min(200, Math.max(1, Math.trunc(options?.limit ?? 50)));
    const offset =
      options?.cursor && /^[0-9]+$/.test(options.cursor) ? Number.parseInt(options.cursor, 10) : 0;
    const branches = filtered.slice(offset, offset + limit);
    const nextOffset = offset + branches.length;
    const truncated = nextOffset < filtered.length;
    return {
      git: true,
      currentBranch: state.currentBranch,
      defaultBranch: state.defaultBranch,
      pinnedBranches,
      branches,
      truncated,
      ...(truncated ? { nextCursor: String(nextOffset) } : {}),
      totalCount: filtered.length,
    };
  };

  const requestLocalProjectBranches = async (
    machineId: MachineId,
    localProjectId: LocalProjectId,
    requestedByUserId: string,
    options?: { query?: string; limit?: number; cursor?: string; timeoutMs?: number }
  ): Promise<LocalProjectListBranchesRpcResponse | null> => {
    try {
      await waitForMachineRoute(machineId);
      if (
        typeof window !== 'undefined' &&
        window.__LODY_ELECTRON__ &&
        getIpcServices() &&
        (deps.isLocalControlMachine?.(machineId) ||
          targetRouter.getPlaneForMachine(machineId) === 'local')
      ) {
        const result = await getIpcServices()!.localProjects.listBranches(
          workspaceId,
          localProjectId,
          {
            query: options?.query,
            limit: options?.limit,
            cursor: options?.cursor,
          }
        );
        if ('error' in result) {
          return {
            type: 'local-project/list-branches_response',
            machineId,
            workspaceId,
            localProjectId,
            success: false,
            error: 'internal_error',
            message: result.error,
          };
        }
        return {
          type: 'local-project/list-branches_response',
          machineId,
          workspaceId,
          localProjectId,
          success: true,
          result,
          observedAtMs: getServerNow(),
        };
      }

      const supportsListBranches = machineSupportsLocalProjectBranchListing({
        protocolCapabilities: await deps.getMachineProtocolCapabilities(machineId),
      });
      if (!supportsListBranches) {
        if (deps.protectedContent) {
          return {
            type: 'local-project/list-branches_response',
            machineId,
            workspaceId,
            localProjectId,
            success: false,
            error: 'unsupported_protocol',
            message: 'Update Lody on this machine to load branches in an encrypted workspace.',
          };
        }
        const legacyResponse = await (
          await getMachineRpcClient(machineId)
        ).requestLocalProjectGitState({
          localProjectId,
          requestedByUserId,
          timeoutMs: options?.timeoutMs ?? 30_000,
        });
        if (!legacyResponse) return null;
        if (!legacyResponse.success) {
          return {
            type: 'local-project/list-branches_response',
            machineId,
            workspaceId,
            localProjectId,
            success: false,
            error: legacyResponse.error,
            message: legacyResponse.message,
          };
        }
        return {
          type: 'local-project/list-branches_response',
          machineId,
          workspaceId,
          localProjectId,
          success: true,
          result: projectGitStateToBranchListResult(legacyResponse.state, options),
          observedAtMs: legacyResponse.observedAtMs,
        };
      }

      return await (
        await getMachineRpcClient(machineId)
      ).requestLocalProjectBranches({
        localProjectId,
        requestedByUserId,
        query: options?.query,
        limit: options?.limit,
        cursor: options?.cursor,
        timeoutMs: options?.timeoutMs ?? 30_000,
      });
    } catch (error) {
      return {
        type: 'local-project/list-branches_response',
        machineId,
        workspaceId,
        localProjectId,
        success: false,
        error: 'internal_error',
        message: error instanceof Error ? error.message : String(error),
      };
    }
  };

  /**
   * Read-only `.gitmodules` probe of a registered local project, used by the
   * Project group editor. The local plane answers through Local Machine RPC; a
   * remote machine through Streams. `null` is "no answer", never "no submodules".
   */
  const requestProjectProbeLocalMember = async (
    machineId: MachineId,
    localProjectId: LocalProjectId,
    requestedByUserId: string,
    options?: { timeoutMs?: number }
  ): Promise<ProjectProbeLocalMemberResult | null> => {
    try {
      if (await canUseLocalMachineRpc(machineId)) {
        const result = await sendLocalMachineRpcRequest({
          machineId,
          workspaceId,
          method: 'project/probe-local-member',
          params: { localProjectId },
          timeoutMs: options?.timeoutMs ?? 30_000,
        });
        const parsed = ProjectProbeLocalMemberResultSchema.safeParse(result);
        return parsed.success ? parsed.data : null;
      }
      return await (
        await getMachineRpcClient(machineId)
      ).requestProjectProbeLocalMember({
        localProjectId,
        requestedByUserId,
        timeoutMs: options?.timeoutMs ?? 30_000,
      });
    } catch (error) {
      console.warn('Project member probe failed', error);
      return null;
    }
  };

  const requestLocalProjectControl = async (
    request: LocalProjectControlRequest,
    options?: { timeoutMs?: number }
  ): Promise<LocalProjectControlResponse | null> => {
    try {
      await waitForMachineRoute(request.machineId);
      const adapted = adaptLocalProjectControlRequestToMachine(
        { protocolCapabilities: await deps.getMachineProtocolCapabilities(request.machineId) },
        request
      );
      if (!adapted) return unsupportedLocalProjectControlResponse(request.type);
      request = adapted;
      const ipc = getIpcServices();
      if (
        ipc &&
        window.__LODY_ELECTRON__ &&
        (targetRouter.getPlaneForMachine(request.machineId) === 'local' ||
          deps.isLocalControlMachine?.(request.machineId) === true)
      ) {
        return await ipc.localProjects.control(request);
      }
      const response = await (
        await getMachineRpcClient(request.machineId)
      ).requestLocalProjectControl({
        request,
        timeoutMs: options?.timeoutMs ?? 120_000,
      });
      return (
        response ?? {
          ok: false,
          type: request.type,
          error: 'execution_failed',
          message: `Machine ${request.machineId} did not respond before the request timed out.`,
        }
      );
    } catch (error) {
      return {
        ok: false,
        type: request.type,
        error: 'execution_failed',
        message: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const requestMemoryProvider = async (
    machineId: MachineId,
    params: MemoryProviderRequest
  ): Promise<MemoryProviderResponse> => {
    const fail = (error: string): MemoryProviderResponse => ({
      type: 'machine/memory',
      status: 'error',
      memories: [],
      error,
    });
    try {
      await targetRouter.resolvePlaneForMachine(machineId, {
        timeoutMs: LOCAL_MACHINE_ID_READY_TIMEOUT_MS,
      });
      const capabilities = await deps.getMachineProtocolCapabilities(machineId);
      if (!machineSupportsMemoryProviders({ protocolCapabilities: capabilities ?? undefined }))
        return fail('Update this machine to use memory providers.');
      if (
        isLocalOnlyMemoryProvider(params.providerId) &&
        !machineSupportsAccountMemoryProviders({ protocolCapabilities: capabilities ?? undefined })
      )
        return fail('Update Lody on this machine to use this memory provider.');
      if (
        (params.action === 'uninstall' || params.action === 'uninstallPoll') &&
        !machineSupportsMemoryProviderUninstall({ protocolCapabilities: capabilities ?? undefined })
      )
        return fail('Update Lody on this machine to uninstall this memory provider.');
      /** An older daemon rejects the field, so its refresh reads whatever it has. */
      const request: MemoryProviderRequest =
        params.action === 'list' &&
        params.fresh &&
        !machineSupportsFreshMemoryRead({ protocolCapabilities: capabilities ?? undefined })
          ? { action: 'list', providerId: params.providerId }
          : params;
      const plane = targetRouter.getPlaneForMachine(machineId);
      if (plane === null) return fail('Machine RPC routing is not available.');
      if (plane === 'local') {
        const sender = getLocalMachineRpcSender();
        if (!sender) return fail('Local Machine RPC is not available.');
        const response = await sender({
          machineId,
          workspaceId,
          method: 'machine/memory',
          params: request,
          timeoutMs: 60_000,
        });
        return response.ok
          ? MemoryProviderResponseSchema.parse(response.result)
          : fail(response.error);
      }
      return (
        (await (await getMachineRpcClient(machineId)).requestMemoryProvider(request)) ??
        fail('Memory request timed out.')
      );
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  };

  const requestMemoryRepo = async (
    machineId: MachineId,
    request: MachineMemoryRepoRequest
  ): Promise<MachineMemoryRepoResponse> => {
    const fail = (
      error: string,
      errorCode: 'unavailable' | 'invalid_path' = 'unavailable'
    ): MachineMemoryRepoResponse => ({
      type: 'machine/memory-repo',
      ok: false,
      errorCode,
      error,
    });
    try {
      const parsed = MachineMemoryRepoRequestSchema.parse(request);
      await targetRouter.resolvePlaneForMachine(machineId, {
        timeoutMs: LOCAL_MACHINE_ID_READY_TIMEOUT_MS,
      });
      const capabilities = await deps.getMachineProtocolCapabilities(machineId);
      if (!machineSupportsMemoryRepos({ protocolCapabilities: capabilities ?? undefined })) {
        return fail('Update Lody on this machine to use Lody Memory.', 'unavailable');
      }
      const plane = targetRouter.getPlaneForMachine(machineId);
      if (plane === null) return fail('Machine RPC routing is not available.');
      const directSender =
        plane === 'local' ? getLocalMachineRpcSender() : (deps.requestEncryptedFeature ?? null);
      if (plane === 'local' && !directSender) return fail('Local Machine RPC is not available.');
      if (directSender) {
        const response = await directSender({
          machineId,
          workspaceId,
          method: 'machine/memory-repo',
          params: parsed,
          timeoutMs: 60_000,
        });
        return response.ok
          ? MachineMemoryRepoResponseSchema.parse(response.result)
          : fail(response.error);
      }
      if (deps.protectedContent) return fail(workspaceFeatureUnavailableMessage('rpc'));
      return (
        (await (await getMachineRpcClient(machineId)).requestMemoryRepo(parsed)) ??
        fail('Memory repository request timed out.')
      );
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  };

  const requestMachinePiExtensions = async (
    machineId: MachineId,
    options?: { configId?: AgentConfigId }
  ): Promise<MachinePiExtensionsResponse> => {
    const fail = (error: string): MachinePiExtensionsResponse => ({ success: false, error });
    try {
      await targetRouter.resolvePlaneForMachine(machineId, {
        timeoutMs: LOCAL_MACHINE_ID_READY_TIMEOUT_MS,
      });
      const plane = targetRouter.getPlaneForMachine(machineId);
      if (plane === null) {
        return fail('Machine RPC routing is not available.');
      }
      const protocolCapabilities = await deps.getMachineProtocolCapabilities(machineId);
      if (!machineSupportsPiExtensions({ protocolCapabilities })) {
        return fail('This machine does not support Pi extension scanning. Update the local agent.');
      }
      if (plane === 'local') {
        const sender = getLocalMachineRpcSender();
        if (!sender) {
          return fail('Local Machine RPC is not available.');
        }
        const response = await sender({
          machineId,
          workspaceId,
          method: 'machine/pi-extensions',
          params: { configId: options?.configId },
          // Above the daemon's worst case: 120 s runtime ensure + 30 s scan.
          timeoutMs: 180_000,
        });
        if (!response.ok) {
          return fail(response.error);
        }
        return response.result as MachinePiExtensionsResponse;
      }
      const result = await (
        await getMachineRpcClient(machineId)
      ).requestMachinePiExtensions({ configId: options?.configId, timeoutMs: 180_000 });
      if (result === null) {
        return fail('Pi extension scan request timed out.');
      }
      return result;
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  };

  const requestMachineBugReport = async (
    machineId: MachineId,
    args: {
      description: string;
      reporterUserId: string;
      requestToken: string;
      clientLog?: BugReportClientLog;
    },
    options?: { timeoutMs?: number }
  ): Promise<MachineBugReportResponse | null> => {
    try {
      const { clientLog, ...report } = args;
      // The request schema is strict: an older daemon rejects the whole report
      // when the field is present, so the client log goes only where it is understood.
      const sendClientLog =
        clientLog !== undefined &&
        machineSupportsBugReportClientLog({
          protocolCapabilities: await deps.getMachineProtocolCapabilities(machineId),
        });
      return await (
        await getMachineRpcClient(machineId)
      ).requestMachineBugReport({
        ...report,
        ...(sendClientLog ? { clientLog } : {}),
        timeoutMs: options?.timeoutMs ?? 120_000,
      });
    } catch (error) {
      return {
        type: 'machine/bug-report_response',
        machineId,
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const requestLocalMcpTools = async (
    machineId: MachineId,
    server: WorkspaceMcpServerMeta,
    requesterUserId?: string
  ) => {
    const protocolCapabilities = await deps.getMachineProtocolCapabilities(machineId);
    if (
      !machineSupportsProtocolCapability(
        { protocolCapabilities },
        MACHINE_PROTOCOL_CAPABILITIES.mcpToolDiscovery,
        MCP_TOOL_DISCOVERY_PROTOCOL_VERSION
      ) ||
      !(await canUseLocalMachineRpc(machineId))
    ) {
      throw new Error('MCP tool discovery requires a supported local daemon.');
    }
    const result = await sendLocalMachineRpcRequest({
      machineId,
      workspaceId,
      method: 'mcp/list-tools',
      params: {
        server,
        ...(requesterUserId &&
        machineSupportsProtocolCapability(
          { protocolCapabilities },
          MACHINE_PROTOCOL_CAPABILITIES.mcpLocalAuthentication,
          MCP_LOCAL_AUTHENTICATION_PROTOCOL_VERSION
        )
          ? { requesterUserId }
          : {}),
      },
      timeoutMs: 35_000,
    });
    return McpToolListResultSchema.parse(result);
  };

  const requestLocalMcpAuthentication = async (
    machineId: MachineId,
    params: Extract<LocalMachineRpcRequest, { method: 'mcp/authentication' }>['params']
  ) => {
    const protocolCapabilities = await deps.getMachineProtocolCapabilities(machineId);
    if (
      !machineSupportsProtocolCapability(
        { protocolCapabilities },
        MACHINE_PROTOCOL_CAPABILITIES.mcpLocalAuthentication,
        MCP_LOCAL_AUTHENTICATION_PROTOCOL_VERSION
      ) ||
      !(await canUseLocalMachineRpc(machineId))
    ) {
      throw new Error('MCP authentication requires a supported local daemon.');
    }
    return McpAuthenticationResultSchema.parse(
      await sendLocalMachineRpcRequest({
        machineId,
        workspaceId,
        method: 'mcp/authentication',
        params,
        timeoutMs: 35_000,
      })
    );
  };

  const executeSealedMachineRpc = async <M extends SealedControlRpcMethod, TResult>(args: {
    machineId: MachineId;
    method: M;
    operation:
      | unknown
      | ((ctx: { readonly requestId: string; readonly runtimeNonce: string }) => Promise<unknown>);
    send: (
      client: LoroStreamsMachineRpcClient,
      params: SealedControlRpcParams
    ) => Promise<SealedControlRpcResponseMap[M] | SealedControlRpcFailure | null>;
    parseResult: (raw: unknown) => TResult;
    label: string;
    requestEnvelopeSchema?: Parameters<typeof encryptRpcSecret>[3];
    responseEnvelopeSchema?: Parameters<
      Awaited<ReturnType<typeof createRpcSecretRecipient>>['decrypt']
    >[2];
  }): Promise<TResult> => {
    const client = await getMachineRpcClient(args.machineId);
    const requestId = crypto.randomUUID();
    await requireMachineRpcSecret(args.machineId);
    const prepared = await args.send(client, {
      action: 'prepare',
      requestId,
      rpcSecretVersion: 2 as const,
    });
    if (!prepared || isSealedControlFailure(prepared)) {
      throw new Error(sealedControlFailureMessage(args.label, prepared));
    }
    if (prepared.action !== 'prepare' || prepared.machineId !== args.machineId) {
      throw new Error(`${args.label} remote request could not be prepared.`);
    }
    const resolvedOperation =
      typeof args.operation === 'function'
        ? await args.operation({ requestId, runtimeNonce: prepared.runtimeNonce })
        : args.operation;
    const responseRecipient = await createRpcSecretRecipient();
    try {
      const context = JSON.stringify([
        args.method,
        workspaceId,
        args.machineId,
        requestId,
        prepared.runtimeNonce,
      ]);
      const operationEnvelope = await encryptRpcSecret(
        prepared.operationPublicKey,
        JSON.stringify(resolvedOperation),
        context,
        args.requestEnvelopeSchema
      );
      const executed = await args.send(client, {
        action: 'execute',
        requestId,
        runtimeNonce: prepared.runtimeNonce,
        operationEnvelope,
        responseKey: responseRecipient.publicKey,
      });
      if (!executed || isSealedControlFailure(executed)) {
        throw new Error(sealedControlFailureMessage(args.label, executed));
      }
      if (
        executed.action !== 'execute' ||
        executed.machineId !== args.machineId ||
        executed.requestId !== requestId
      ) {
        throw new Error(`${args.label} remote operation returned an invalid response.`);
      }
      const decoded = JSON.parse(
        await responseRecipient.decrypt(
          executed.resultEnvelope,
          context,
          args.responseEnvelopeSchema
        )
      ) as { result?: unknown };
      return args.parseResult(decoded.result);
    } finally {
      responseRecipient.dispose();
    }
  };

  const requestSorbetRemoteRpc = async (machineId: MachineId, operation: unknown) =>
    executeSealedMachineRpc({
      machineId,
      method: 'machine/sorbet-control',
      operation: SorbetRemoteControlOperationSchema.parse(operation),
      send: (client, params) => client.requestMachineSorbetControl(params),
      parseResult: (raw) => SorbetRemoteControlResultSchema.parse(raw),
      label: 'Sorbet',
      responseEnvelopeSchema: SorbetRemoteResultEnvelopeSchema,
    });

  /**
   * Single plane-aware control dispatcher shared by sealed machine controls (`machine/git-host-control`,
   * `machine/bot-triggers`, `machine/bot-requests`). Invariant: `deps.protectedContent` never falls back to ordinary Streams
   * when `deps.requestEncryptedFeature` is unavailable.
   */
  const dispatchSealedMachineControl = async <
    M extends Extract<
      SealedControlRpcMethod,
      'machine/git-host-control' | 'machine/bot-triggers' | 'machine/bot-requests'
    >,
    TResult,
  >(args: {
    machineId: MachineId;
    method: M;
    params: Extract<LocalMachineRpcRequest, { method: M }>['params'];
    timeoutMs: number;
    label: string;
    checkCapability: (
      capabilities: MachineProtocolCapabilities | undefined,
      plane: 'local' | 'cloud'
    ) => { ok: true; useLocalRpc: boolean } | { ok: false; error: string };
    localFallback?: () => Promise<TResult>;
    canSendSealed?: () => { ok: true } | { ok: false; error: string };
    prepareSealedOperation?: (ctx: {
      readonly requestId: string;
      readonly runtimeNonce: string;
    }) => Promise<unknown>;
    /** Called right before the operation itself leaves; refusals until then are certain. */
    onSend?: () => void;
    sendSealed: (
      client: LoroStreamsMachineRpcClient,
      params: SealedControlRpcParams
    ) => Promise<SealedControlRpcResponseMap[M] | SealedControlRpcFailure | null>;
    parseResult: (raw: unknown) => TResult;
    fail: (error: string) => TResult;
    requestEnvelopeSchema?: Parameters<typeof encryptRpcSecret>[3];
    responseEnvelopeSchema?: Parameters<
      Awaited<ReturnType<typeof createRpcSecretRecipient>>['decrypt']
    >[2];
  }): Promise<TResult> => {
    try {
      await targetRouter.resolvePlaneForMachine(args.machineId, {
        timeoutMs: LOCAL_MACHINE_ID_READY_TIMEOUT_MS,
      });
      const plane = targetRouter.getPlaneForMachine(args.machineId);
      if (plane === null) return args.fail('Machine RPC routing is not available.');
      const capabilities = (await deps.getMachineProtocolCapabilities(args.machineId)) ?? undefined;
      const cap = args.checkCapability(capabilities, plane);
      if (!cap.ok) return args.fail(cap.error);

      const directSender =
        plane === 'local'
          ? cap.useLocalRpc
            ? getLocalMachineRpcSender()
            : undefined
          : deps.requestEncryptedFeature;
      if (directSender) {
        args.onSend?.();
        const response = await directSender({
          machineId: args.machineId,
          workspaceId,
          method: args.method,
          params: args.params,
          timeoutMs: args.timeoutMs,
        } as Extract<LocalMachineRpcRequest, { method: M }>);
        return response.ok ? args.parseResult(response.result) : args.fail(response.error);
      }
      if (plane === 'local') {
        return args.localFallback
          ? await args.localFallback()
          : args.fail('Local Machine RPC is not available.');
      }
      if (deps.protectedContent) {
        return args.fail(workspaceFeatureUnavailableMessage('rpc'));
      }
      if (args.canSendSealed) {
        const allowed = args.canSendSealed();
        if (!allowed.ok) return args.fail(allowed.error);
      }
      const { prepareSealedOperation } = args;
      return await executeSealedMachineRpc({
        machineId: args.machineId,
        method: args.method,
        operation: prepareSealedOperation
          ? async (ctx: { readonly requestId: string; readonly runtimeNonce: string }) => {
              const sealed = await prepareSealedOperation(ctx);
              args.onSend?.();
              return sealed;
            }
          : args.params,
        send: args.sendSealed,
        parseResult: args.parseResult,
        label: args.label,
        requestEnvelopeSchema: args.requestEnvelopeSchema,
        responseEnvelopeSchema: args.responseEnvelopeSchema,
      });
    } catch (error) {
      return args.fail(error instanceof Error ? error.message : String(error));
    }
  };

  const requestMachineGitHostControl = async (
    machineId: MachineId,
    operation: MachineGitHostControlOperation
  ): Promise<MachineGitHostControlResult> => {
    const fail = (error: string): MachineGitHostControlResult => ({
      type: 'machine/git-host-control',
      ok: false,
      error,
    });
    let parsedOperation: MachineGitHostControlOperation;
    try {
      parsedOperation = MachineGitHostControlOperationSchema.parse(operation);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
    const requiredVersion = requiredGitHostControlVersion(parsedOperation.action);
    return await dispatchSealedMachineControl({
      machineId,
      method: 'machine/git-host-control',
      params: parsedOperation,
      timeoutMs: 35_000,
      label: 'Git host',
      checkCapability: (capabilities) => {
        if (
          machineSupportsProtocolCapability(
            { protocolCapabilities: capabilities },
            MACHINE_PROTOCOL_CAPABILITIES.gitHostControl,
            requiredVersion
          )
        ) {
          return { ok: true, useLocalRpc: true };
        }
        return {
          ok: false,
          error:
            requiredVersion >= 4
              ? 'Update Lody on this machine to view GitHub Pull Requests with local gh credentials.'
              : requiredVersion >= 3
                ? 'Update Lody on this machine to list Pull Requests and Merge Requests from machine-local Git hosts.'
                : requiredVersion > 1
                  ? 'Update Lody on this machine to use GitLab Merge Requests and managed repositories.'
                  : 'Update Lody on this machine to configure Git hosts.',
        };
      },
      sendSealed: (client, params) => client.requestMachineGitHostControl(params),
      parseResult: (raw) => MachineGitHostControlResultSchema.parse(raw),
      fail,
      requestEnvelopeSchema: MachineGitHostRequestSecretEnvelopeSchema,
      responseEnvelopeSchema: MachineGitHostResultSecretEnvelopeSchema,
    });
  };

  const requestMachineBotTriggers = async (
    machineId: MachineId,
    operation: MachineBotTriggersOperation
  ): Promise<SessionBotTriggersResponse> => {
    const fail = (error: string): SessionBotTriggersResponse => ({
      type: 'session/bot-triggers_response',
      sessionId: operation.sessionId,
      ok: false,
      error,
    });
    let parsedOperation: MachineBotTriggersOperation;
    try {
      parsedOperation = MachineBotTriggersOperationSchema.parse(operation);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
    return await dispatchSealedMachineControl({
      machineId,
      method: 'machine/bot-triggers',
      params: parsedOperation,
      timeoutMs: 45_000,
      label: 'Bot connectors',
      checkCapability: (capabilities, plane) => {
        const supported = machineSupportsBotTriggersControl({ protocolCapabilities: capabilities });
        if (plane === 'local') return { ok: true, useLocalRpc: supported };
        return supported
          ? { ok: true, useLocalRpc: false }
          : {
              ok: false,
              error: 'Update Lody on this machine to manage remote Bot triggers and connectors.',
            };
      },
      localFallback: async () => {
        await deps.waitForContentAdmission?.();
        const localRes = await sendLocalSessionControl({
          type: 'session/bot-triggers',
          machineId,
          workspaceId,
          sessionId: parsedOperation.sessionId,
          action: parsedOperation.action,
        });
        if (!localRes.ok) return fail(localRes.error);
        const reply = localRes.responses.find(
          (item): item is SessionBotTriggersResponse =>
            item.type === 'session/bot-triggers_response'
        );
        return reply
          ? SessionBotTriggersResponseSchema.parse(reply)
          : fail('Bot connector control returned no response.');
      },
      canSendSealed: () =>
        deps.signBotOwnerProof
          ? { ok: true }
          : { ok: false, error: 'Remote Bot connector authorization is unavailable.' },
      prepareSealedOperation: async ({ requestId, runtimeNonce }) => {
        const ownerProof = await deps.signBotOwnerProof!({
          workspaceId,
          machineId,
          requestId,
          runtimeNonce,
          method: 'machine/bot-triggers',
          operation: parsedOperation,
        });
        if (!ownerProof) throw new Error('Only the Bot owner can manage connectors');
        return { ...parsedOperation, ownerProof };
      },
      sendSealed: (client, params) => client.requestMachineBotTriggers(params),
      parseResult: (raw) => SessionBotTriggersResponseSchema.parse(raw),
      fail,
    });
  };

  /**
   * Sends one owner decision to the Bot's host. A failure after the decision left this
   * device answers `unconfirmed`: the host may already have applied it, so the caller
   * reads the request's actual state and never sends the decision again on its own.
   */
  const requestMachineBotRequests = async (
    machineId: MachineId,
    operation: MachineBotRequestsOperation
  ): Promise<SessionBotRequestsResponse> => {
    let sent = false;
    let refusal: BotCollabActionErrorCode | undefined;
    const fail = (error: string): SessionBotRequestsResponse => {
      const code = refusal ?? (sent ? 'unconfirmed' : undefined);
      return {
        type: 'session/bot-requests_response',
        sessionId: operation.sessionId,
        ok: false,
        ...(code ? { code } : {}),
        error,
      };
    };
    const parsed = MachineBotRequestsOperationSchema.safeParse(operation);
    if (!parsed.success) return fail(parsed.error.message);
    const params = parsed.data;
    return await dispatchSealedMachineControl({
      machineId,
      method: 'machine/bot-requests',
      params,
      timeoutMs: 45_000,
      label: 'Bot requests',
      checkCapability: (capabilities, plane) => {
        if (
          plane === 'local' ||
          machineSupportsBotRequestsControl({ protocolCapabilities: capabilities })
        ) {
          return { ok: true, useLocalRpc: true };
        }
        refusal = 'machine_outdated';
        return { ok: false, error: 'Update Lody on this machine to answer Bot requests remotely.' };
      },
      canSendSealed: () =>
        deps.signBotOwnerProof
          ? { ok: true }
          : { ok: false, error: 'Remote Bot request authorization is unavailable.' },
      prepareSealedOperation: async ({ requestId, runtimeNonce }) => {
        const ownerProof = await deps.signBotOwnerProof!({
          workspaceId,
          machineId,
          requestId,
          runtimeNonce,
          method: 'machine/bot-requests',
          operation: params,
        });
        if (!ownerProof) {
          refusal = 'not_owner';
          throw new Error('Only the Bot owner can act on incoming collaboration requests');
        }
        return { ...params, ownerProof };
      },
      onSend: () => {
        sent = true;
      },
      sendSealed: (client, sealed) => client.requestMachineBotRequests(sealed),
      parseResult: (raw) => SessionBotRequestsResponseSchema.parse(raw),
      fail,
    });
  };

  /** Same-computer IPC, or the sealed exchange of an encrypted workspace; never a plain network route. */
  const requestMachineAgentConfig = async (
    machineId: MachineId,
    operation: AgentConfigControlOperation
  ): Promise<AgentConfigControlResult> => {
    const unavailable = (error: string): AgentConfigControlResult => ({
      ok: false,
      code: 'unavailable',
      error,
    });
    try {
      const parsed = AgentConfigControlOperationSchema.parse(operation);
      const local = await canUseLocalMachineRpc(machineId);
      const protocolCapabilities = await deps.getMachineProtocolCapabilities(machineId);
      if (!machineOwnsAgentConfig({ protocolCapabilities }))
        return unavailable('Update Lody on this machine to change its Agents.');
      const request = {
        workspaceId,
        machineId,
        method: 'machine/agent-config' as const,
        timeoutMs: 30_000,
      };
      if (local) {
        const response = await getLocalMachineRpcSender()!({ ...request, params: parsed });
        if (!response.ok) return unavailable(response.error);
        const result = AgentConfigRpcResultSchema.parse(response.result);
        return result.action === 'operation'
          ? result.outcome
          : unavailable('The machine answered a different Agent request.');
      }
      const sendEncrypted = deps.requestEncryptedFeature;
      if (!sendEncrypted) {
        if (deps.protectedContent) return unavailable(workspaceFeatureUnavailableMessage('rpc'));
        return await (await getMachineRpcClient(machineId)).requestMachineAgentConfig(parsed);
      }
      return await requestSealedAgentConfig({
        workspaceId,
        machineId,
        operation: parsed,
        send: async (params, expectedDevice) => {
          let requesterDevice = '';
          const response = await sendEncrypted(
            { ...request, params },
            {
              expectedDevice,
              onPrepared: (device) => {
                requesterDevice = device;
              },
            }
          );
          return { requesterDevice, response };
        },
      });
    } catch (error) {
      return unavailable(error instanceof Error ? error.message : String(error));
    }
  };

  const requestLocalSorbetCredentials = async (
    machineId: MachineId,
    request:
      | Pick<
          Extract<LocalMachineRpcRequest, { method: 'sorbet/credentials-list' }>,
          'method' | 'params'
        >
      | Pick<
          Extract<LocalMachineRpcRequest, { method: 'sorbet/credentials-logout' }>,
          'method' | 'params'
        >
  ) => {
    const protocolCapabilities = await deps.getMachineProtocolCapabilities(machineId);
    const local = await canUseLocalMachineRpc(machineId);
    if (!local && targetRouter.getPlaneForMachine(machineId) !== 'cloud') {
      throw new Error('Local Machine RPC is not available.');
    }
    const supportsSorbetRpc = machineSupportsProtocolCapability(
      { protocolCapabilities },
      MACHINE_PROTOCOL_CAPABILITIES.sorbetRemoteRpc,
      SORBET_REMOTE_RPC_PROTOCOL_VERSION
    );
    const capability = local
      ? MACHINE_PROTOCOL_CAPABILITIES.sorbetCredentials
      : supportsSorbetRpc
        ? MACHINE_PROTOCOL_CAPABILITIES.sorbetRemoteRpc
        : 'sorbetCredentialsRemote';
    const catalogRead =
      request.method === 'sorbet/credentials-list' && request.params.configId === undefined;
    const credentialsVersion = catalogRead ? SORBET_CREDENTIALS_PROTOCOL_VERSION : 1;
    if (
      !machineSupportsProtocolCapability(
        { protocolCapabilities },
        capability,
        supportsSorbetRpc && !local ? SORBET_REMOTE_RPC_PROTOCOL_VERSION : credentialsVersion
      ) ||
      (catalogRead &&
        !local &&
        supportsSorbetRpc &&
        !machineSupportsProtocolCapability(
          { protocolCapabilities },
          MACHINE_PROTOCOL_CAPABILITIES.sorbetCredentials,
          credentialsVersion
        ))
    ) {
      throw new Error('Sorbet credentials are unsupported on this machine.');
    }
    const rpcRequest = { ...request, machineId, workspaceId, timeoutMs: 35_000 };
    let rawResult: unknown;
    if (local) {
      rawResult = await sendLocalMachineRpcRequest(rpcRequest);
    } else if (capability === MACHINE_PROTOCOL_CAPABILITIES.sorbetRemoteRpc) {
      rawResult = await requestSorbetRemoteRpc(machineId, request);
    } else {
      if (!deps.requestEncryptedFeature)
        throw new Error('Protected Sorbet credentials transport unavailable.');
      const response = await deps.requestEncryptedFeature(rpcRequest);
      if (!response.ok) throw new Error(response.error);
      rawResult = response.result;
    }
    const result = SorbetCredentialsResultSchema.parse(rawResult);
    if (result.type !== request.method) throw new Error('Unexpected Sorbet credentials response.');
    return result;
  };

  /** Sorbet control-plane reads and writes are owner-scoped like the credentials panel. */
  const requestLocalSorbetProviders = async (
    machineId: MachineId,
    request:
      | Pick<
          Extract<LocalMachineRpcRequest, { method: 'sorbet/providers-list' }>,
          'method' | 'params'
        >
      | Pick<
          Extract<LocalMachineRpcRequest, { method: 'sorbet/providers-create' }>,
          'method' | 'params'
        >
      | Pick<
          Extract<LocalMachineRpcRequest, { method: 'sorbet/providers-update' }>,
          'method' | 'params'
        >
      | Pick<
          Extract<LocalMachineRpcRequest, { method: 'sorbet/providers-delete' }>,
          'method' | 'params'
        >
      | Pick<
          Extract<LocalMachineRpcRequest, { method: 'sorbet/providers-refresh' }>,
          'method' | 'params'
        >
      | Pick<Extract<LocalMachineRpcRequest, { method: 'sorbet/models-list' }>, 'method' | 'params'>
      | Pick<
          Extract<LocalMachineRpcRequest, { method: 'sorbet/provider-endpoints-list' }>,
          'method' | 'params'
        >
      | Pick<
          Extract<LocalMachineRpcRequest, { method: 'sorbet/provider-endpoints-set' }>,
          'method' | 'params'
        >
      | Pick<
          Extract<LocalMachineRpcRequest, { method: 'sorbet/provider-endpoints-reset' }>,
          'method' | 'params'
        >
      | Pick<
          Extract<LocalMachineRpcRequest, { method: 'sorbet/local-providers-probe' }>,
          'method' | 'params'
        >
  ) => {
    const protocolCapabilities = await deps.getMachineProtocolCapabilities(machineId);
    const local = await canUseLocalMachineRpc(machineId);
    if (!local && targetRouter.getPlaneForMachine(machineId) !== 'cloud') {
      throw new Error('Local Machine RPC is not available.');
    }
    const supportsSorbetRpc = machineSupportsProtocolCapability(
      { protocolCapabilities },
      MACHINE_PROTOCOL_CAPABILITIES.sorbetRemoteRpc,
      SORBET_REMOTE_RPC_PROTOCOL_VERSION
    );
    const isEndpointMethod =
      request.method === 'sorbet/provider-endpoints-list' ||
      request.method === 'sorbet/provider-endpoints-set' ||
      request.method === 'sorbet/provider-endpoints-reset';
    const isLocalProbeMethod = request.method === 'sorbet/local-providers-probe';
    const featureCapability = isEndpointMethod
      ? MACHINE_PROTOCOL_CAPABILITIES.sorbetProviderEndpoints
      : isLocalProbeMethod
        ? MACHINE_PROTOCOL_CAPABILITIES.sorbetLocalProviders
        : MACHINE_PROTOCOL_CAPABILITIES.sorbetProviders;
    const featureVersion = isEndpointMethod
      ? SORBET_PROVIDER_ENDPOINTS_PROTOCOL_VERSION
      : isLocalProbeMethod
        ? SORBET_LOCAL_PROVIDERS_PROTOCOL_VERSION
        : request.method === 'sorbet/providers-update'
          ? SORBET_PROVIDERS_UPDATE_PROTOCOL_VERSION
          : request.method === 'sorbet/models-list' && !request.params.configId
            ? SORBET_PROVIDERS_PRECONFIG_MODELS_PROTOCOL_VERSION
            : SORBET_PROVIDERS_CATALOG_PROTOCOL_VERSION;
    const capability = local
      ? featureCapability
      : supportsSorbetRpc
        ? MACHINE_PROTOCOL_CAPABILITIES.sorbetRemoteRpc
        : isEndpointMethod
          ? MACHINE_PROTOCOL_CAPABILITIES.sorbetProviderEndpointsRemote
          : isLocalProbeMethod
            ? MACHINE_PROTOCOL_CAPABILITIES.sorbetLocalProvidersRemote
            : 'sorbetProvidersRemote';
    const hasFeatureSupport = local
      ? machineSupportsProtocolCapability(
          { protocolCapabilities },
          featureCapability,
          featureVersion
        )
      : supportsSorbetRpc
        ? machineSupportsProtocolCapability(
            { protocolCapabilities },
            MACHINE_PROTOCOL_CAPABILITIES.sorbetRemoteRpc,
            SORBET_REMOTE_RPC_PROTOCOL_VERSION
          ) &&
          machineSupportsProtocolCapability(
            { protocolCapabilities },
            featureCapability,
            featureVersion
          )
        : machineSupportsProtocolCapability({ protocolCapabilities }, capability, featureVersion);
    if (!hasFeatureSupport) {
      throw new Error('Sorbet custom providers are unsupported on this machine.');
    }
    const rpcRequest = { ...request, machineId, workspaceId, timeoutMs: 35_000 };
    let rawResult: unknown;
    if (local) {
      rawResult = await sendLocalMachineRpcRequest(rpcRequest);
    } else if (capability === MACHINE_PROTOCOL_CAPABILITIES.sorbetRemoteRpc) {
      rawResult = await requestSorbetRemoteRpc(machineId, request);
    } else {
      if (!deps.requestEncryptedFeature)
        throw new Error('Protected Sorbet providers transport unavailable.');
      const response = await deps.requestEncryptedFeature(rpcRequest);
      if (!response.ok) throw new Error(response.error);
      rawResult = response.result;
    }
    const result = SorbetProvidersResultSchema.parse(rawResult);
    if (result.type !== request.method) throw new Error('Unexpected Sorbet providers response.');
    return result;
  };

  /** Host-wide Sorbet defaults are machine-scoped: no configId, same owner gating. */
  const requestLocalSorbetHostSettings = async (
    machineId: MachineId,
    request:
      | Pick<
          Extract<LocalMachineRpcRequest, { method: 'sorbet/host-settings-get' }>,
          'method' | 'params'
        >
      | Pick<
          Extract<LocalMachineRpcRequest, { method: 'sorbet/host-settings-update' }>,
          'method' | 'params'
        >
  ) => {
    const protocolCapabilities = await deps.getMachineProtocolCapabilities(machineId);
    const local = await canUseLocalMachineRpc(machineId);
    if (!local && targetRouter.getPlaneForMachine(machineId) !== 'cloud') {
      throw new Error('Local Machine RPC is not available.');
    }
    const supportsSorbetRpc = machineSupportsProtocolCapability(
      { protocolCapabilities },
      MACHINE_PROTOCOL_CAPABILITIES.sorbetRemoteRpc,
      SORBET_REMOTE_RPC_PROTOCOL_VERSION
    );
    const ordinaryRemote = !local && supportsSorbetRpc;
    const capability =
      local || ordinaryRemote
        ? MACHINE_PROTOCOL_CAPABILITIES.sorbetHostSettings
        : MACHINE_PROTOCOL_CAPABILITIES.sorbetHostSettingsRemote;
    const supportsVersion = (version: number) =>
      machineSupportsProtocolCapability({ protocolCapabilities }, capability, version);
    if (!supportsVersion(SORBET_HOST_SETTINGS_PROTOCOL_VERSION)) {
      throw new Error('Sorbet Host settings are unsupported on this machine.');
    }
    const supportsFeedback = supportsVersion(
      SORBET_HOST_SETTINGS_HARNESS_FEEDBACK_PROTOCOL_VERSION
    );
    const supportsLocale = supportsVersion(SORBET_HOST_SETTINGS_LOCALE_PROTOCOL_VERSION);
    if (
      request.method === 'sorbet/host-settings-update' &&
      request.params.patch.harnessFeedback &&
      !supportsFeedback
    ) {
      throw new Error('Harness feedback is unsupported on this machine.');
    }
    if (
      request.method === 'sorbet/host-settings-update' &&
      request.params.patch.locale !== undefined &&
      !supportsLocale
    ) {
      throw new Error('Language setting is unsupported on this machine.');
    }
    if (
      request.method === 'sorbet/host-settings-update' &&
      (request.params.patch.defaultChildModel === null ||
        request.params.patch.approvalReviewer === null) &&
      !supportsVersion(SORBET_HOST_SETTINGS_CLEAR_PROTOCOL_VERSION)
    ) {
      // An older daemon's strict schema rejects the null silently downstream;
      // refuse here so the control can say what happened.
      throw new Error('Update Lody on this machine to clear the subagent model.');
    }
    const operation =
      request.method === 'sorbet/host-settings-get'
        ? {
            method: request.method,
            params: {
              ...(supportsFeedback ? { includeHarnessFeedback: true as const } : {}),
              ...(supportsLocale ? { includeLocale: true as const } : {}),
            },
          }
        : {
            method: request.method,
            params: {
              ...request.params,
              ...(supportsLocale ? { includeLocale: true as const } : {}),
            },
          };
    const rpcRequest = { ...operation, machineId, workspaceId, timeoutMs: 35_000 };
    let rawResult: unknown;
    if (local) {
      rawResult = await sendLocalMachineRpcRequest(rpcRequest);
    } else if (ordinaryRemote) {
      rawResult = await requestSorbetRemoteRpc(machineId, operation);
    } else {
      if (!deps.requestEncryptedFeature)
        throw new Error('Protected Sorbet Host settings transport unavailable.');
      const response = await deps.requestEncryptedFeature(rpcRequest);
      if (!response.ok) throw new Error(response.error);
      rawResult = response.result;
    }
    const result = SorbetHostSettingsResultSchema.parse(rawResult);
    if (result.type !== request.method)
      throw new Error('Unexpected Sorbet Host settings response.');
    return result;
  };

  /** Machine-wide Sorbet/Pi plugin discovery and `plugins.json` configuration. */
  const requestLocalSorbetPlugins = async (
    machineId: MachineId,
    request:
      | Pick<
          Extract<LocalMachineRpcRequest, { method: 'sorbet/plugins-scan' }>,
          'method' | 'params'
        >
      | Pick<
          Extract<LocalMachineRpcRequest, { method: 'sorbet/plugins-config-get' }>,
          'method' | 'params'
        >
      | Pick<
          Extract<LocalMachineRpcRequest, { method: 'sorbet/plugins-config-update' }>,
          'method' | 'params'
        >
      | Pick<
          Extract<LocalMachineRpcRequest, { method: 'sorbet/plugins-entry-configure' }>,
          'method' | 'params'
        >
  ) => {
    const protocolCapabilities = await deps.getMachineProtocolCapabilities(machineId);
    const local = await canUseLocalMachineRpc(machineId);
    if (!local && targetRouter.getPlaneForMachine(machineId) !== 'cloud') {
      throw new Error('Local Machine RPC is not available.');
    }
    const supportsSorbetRpc = machineSupportsProtocolCapability(
      { protocolCapabilities },
      MACHINE_PROTOCOL_CAPABILITIES.sorbetRemoteRpc,
      SORBET_REMOTE_RPC_PROTOCOL_VERSION
    );
    const ordinaryRemote = !local && supportsSorbetRpc;
    const capability =
      local || ordinaryRemote
        ? MACHINE_PROTOCOL_CAPABILITIES.sorbetPlugins
        : MACHINE_PROTOCOL_CAPABILITIES.sorbetPluginsRemote;
    const minimumVersion =
      request.method === 'sorbet/plugins-scan' &&
      (request.params.includeCompatibility === true || request.params.locale !== undefined)
        ? SORBET_PLUGINS_COMPATIBILITY_PROTOCOL_VERSION
        : SORBET_PLUGINS_PROTOCOL_VERSION;
    if (!machineSupportsProtocolCapability({ protocolCapabilities }, capability, minimumVersion)) {
      throw new Error('Sorbet plugins are unsupported on this machine.');
    }
    const rpcRequest = { ...request, machineId, workspaceId, timeoutMs: 35_000 };
    let rawResult: unknown;
    if (local) {
      rawResult = await sendLocalMachineRpcRequest(rpcRequest);
    } else if (ordinaryRemote) {
      rawResult = await requestSorbetRemoteRpc(machineId, request);
    } else {
      if (!deps.requestEncryptedFeature)
        throw new Error('Protected Sorbet plugins transport unavailable.');
      const response = await deps.requestEncryptedFeature(rpcRequest);
      if (!response.ok) throw new Error(response.error);
      rawResult = response.result;
    }
    const result = SorbetPluginsResultSchema.parse(rawResult);
    if (result.type !== request.method) throw new Error('Unexpected Sorbet plugins response.');
    return result;
  };

  type PluginRequest = Extract<LocalMachineRpcRequest, { method: `plugin/${string}` }>;
  type PluginCall<T> = T extends PluginRequest ? Pick<T, 'method' | 'params'> : never;
  const requestPlugin = async (
    machineId: MachineId,
    call: PluginCall<PluginRequest>,
    options?: { signal?: AbortSignal; requireLocal?: boolean }
  ) => {
    const request = { ...call, workspaceId, machineId };
    if (new TextEncoder().encode(JSON.stringify(request)).length > 262144)
      throw new Error('Plugin request exceeds 256 KiB');
    await deps.waitForContentAdmission?.();
    const local = !deps.protectedContent && (await canUseLocalMachineRpc(machineId));
    if (local && call.method === 'plugin/control' && call.params.action === 'manage-workflow-grant')
      throw Error('Signed owner grant required');
    if (!local && options?.requireLocal) throw Error('Local plugin route unavailable');
    options?.signal?.throwIfAborted();
    const send = local ? getLocalMachineRpcSender() : deps.requestEncryptedFeature;
    if (!send) {
      throw Object.assign(new Error('Plugin transport unavailable'), {
        code: !deps.protectedContent ? 'local_only' : 'transport_unavailable',
      });
    }
    const reply = local
      ? await send(request)
      : await deps.requestEncryptedFeature!(request, { signal: options?.signal });
    options?.signal?.throwIfAborted();
    if (!reply.ok) throw new Error(reply.error);
    const result = pluginRpcResultSchema.parse(reply.result);
    if (result.type !== call.method) throw new Error('Unexpected plugin response');
    return { ...result, transport: local ? ('local' as const) : ('encrypted' as const) };
  };
  return {
    requestPlugin,
    requestMachineAgentConfig,
    requestLocalSorbetCredentials,
    requestLocalSorbetProviders,
    requestLocalSorbetHostSettings,
    requestLocalSorbetPlugins,
    requestSessionAutomationControl,
    requestLocalMcpTools,
    requestLocalMcpAuthentication,
    requestSessionInteractions,
    requestSessionLiveStatus,
    requestSessionCancel,
    requestSessionQueueOperation,
    requestSessionSteer,
    requestSessionGoal,
    requestSessionTerminate,
    requestSessionFork,
    requestSessionGenerateTitle,
    requestSessionEditAndResend,
    requestSessionDispatchTurn,
    requestFilePreview,
    requestFileDownloadChunk,
    requestLocalCodeCollabFileIndex,
    requestLocalCodeCollabV3Context,
    requestLocalCodeCollabV3Query,
    requestLocalCodeCollabV3Read,
    requestLocalCodeCollabV3Diff,
    requestLocalCodeCollabV3DiffRead,
    requestLocalCodeCollabV3Save,
    requestCodeCollabV3Context,
    requestCodeCollabV3Query,
    requestCodeCollabV3Read,
    requestCodeCollabV3Diff,
    requestCodeCollabV3DiffRead,
    requestCodeCollabV3Save,
    requestCodeCollabOpenText,
    requestCodeCollabRefreshText,
    requestCodeCollabSaveText,
    getDiffBlobTransportOptions,
    requestCodeCollabOpenDiffManifest,
    requestCodeCollabReadBlob,
    requestCodeCollabOpenCurrentDiff,
    requestCodeCollabOpenAllChangesDiff,
    requestCodeCollabOpenTurnDiff,
    requestCodeCollabInitDirectory,
    requestCodeCollabSearchFiles,
    requestCodeCollabListDir,
    requestCodeCollabCheckPaths,
    requestCodeCollabLspDefinition,
    requestCodeCollabLspReferences,
    requestSessionPreviewCreate,
    resolveMachineTargetPlane,
    requestSessionPreviewEndpointAcquire,
    requestSessionPreviewEndpointRelease,
    requestSessionPreviewRevoke,
    requestSessionPreviewStatus,
    requestIosSimulatorControl,
    requestAndroidEmulatorControl,
    requestLocalProjectGitState,
    requestLocalProjectBranches,
    requestProjectProbeLocalMember,
    requestLocalProjectControl,
    requestMachineBugReport,
    requestMemoryProvider,
    requestMemoryRepo,
    requestMachineGitHostControl,
    requestMachineBotTriggers,
    requestMachineBotRequests,
    requestMachinePiExtensions,
  };
}
