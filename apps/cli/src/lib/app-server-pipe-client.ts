import { randomUUID } from 'node:crypto';
import {
  APP_PROTOCOL_NAME,
  APP_SERVER_TRANSPORT_RAW_PIPE_V1,
  encodeWireFrame as encodeSharedWireFrame,
  type WireFrame,
} from '@lody/shared/app-server-wire';
import {
  AppServerPipeConnection,
  type AppServerPipeConnectionState,
} from '@lody/shared/node/app-server-pipe';
import { z } from 'zod';
import { version as cliVersion } from '@/pkg';
import {
  APP_SERVER_RUNNER_TOKEN_ENV,
  AppServerDiscoveryError,
  discoverAppServer,
  hasLegacyDaemonSockets,
  isExplicitAppServerEnabled,
  parseAppServerEndpoint,
  resolveAppServerDataDir,
  resolveRunnerCredentials,
  type AppServerDiscoveryResult,
  type ParsedAppServerEndpoint,
} from './app-server-discovery';

export {
  APP_PROTOCOL_NAME,
  JSONRPC_ERROR_CODES,
  JSONRPC_VERSION,
  MAX_ACTIVE_REASSEMBLY_STREAMS,
  MAX_REASSEMBLED_MESSAGE_BYTES,
  MAX_WIRE_FRAME_HEADER_BYTES,
  MAX_WIRE_FRAME_PAYLOAD_BYTES,
  MAX_WIRE_STREAM_READ_BUFFER_BYTES,
  METHOD_INITIALIZE,
  METHOD_INITIALIZED,
  WIRE_FLAGS_KNOWN_MASK,
  WIRE_FLAG_CAS_REF,
  WIRE_FLAG_COMPRESSED,
  WIRE_FLAG_CONTINUATION,
  WIRE_FLAG_CREDIT_ACK,
  WIRE_FLAG_FIN,
  WIRE_FRAME_HEADER_BYTES,
  WIRE_FRAME_KIND_TAGS,
  WIRE_TAG_TO_FRAME_KIND,
  WireFrameReassembler,
  WireMessageStreamDecoder as WireFrameStreamDecoder,
  WireProtocolError,
  createControlWireFrame,
  decodeWireFrame,
  isControlWireFrameKind,
  splitIntoWireChunks,
  tryDecodeWireFramePrefix,
  type CasBlobRef,
  type ClientRole,
  type DecodedWireFramePrefix,
  type HybridFrameHeader,
  type InitializeResult,
  type JsonRpcNotification,
  type JsonRpcRequestId,
  type ReassembledWireMessage,
  type RunnerInvocationScope,
  type WireFrame,
  type WireFrameKind,
  type WirePriority,
} from '@lody/shared/app-server-wire';

export {
  AppServerRpcError,
  AppServerTransportError,
  classifyAppServerRpcError,
  type AppServerRpcErrorKind,
} from '@lody/shared/node/app-server-pipe';

/** Encode a single wire frame into a Node `Buffer` wrapping the shared 18B codec. */
export function encodeWireFrame(frame: WireFrame): Buffer {
  const bytes = encodeSharedWireFrame(frame);
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export interface MachineRpcParams {
  machineId?: string;
  workspaceId?: string;
  sessionId?: string;
  turnId?: string;
  method: string;
  params?: unknown;
}

const MachineRpcResultSchema = z.object({ ok: z.boolean(), data: z.unknown().optional() });
export type MachineRpcResult = z.infer<typeof MachineRpcResultSchema>;

export interface McpListToolsParams {
  workspaceId?: string;
  sessionId?: string;
}

const McpListToolsResultSchema = z.object({
  tools: z.array(
    z.object({ name: z.string().min(1), description: z.string(), inputSchema: z.unknown() })
  ),
});
export type McpListToolsResult = z.infer<typeof McpListToolsResultSchema>;

export interface McpCallToolParams {
  workspaceId?: string;
  sessionId?: string;
  turnId?: string;
  toolName: string;
  arguments?: unknown;
}

const McpCallToolResultSchema = z.object({ isError: z.boolean(), content: z.unknown().optional() });
export type McpCallToolResult = z.infer<typeof McpCallToolResultSchema>;

export interface SessionCallToolParams {
  workspaceId: string;
  sessionId: string;
  turnId?: string;
  toolName: string;
  arguments?: unknown;
}

const SessionCallToolResultSchema = z.object({ ok: z.boolean(), output: z.unknown().optional() });
export type SessionCallToolResult = z.infer<typeof SessionCallToolResultSchema>;

export interface FileResolveLocalParams {
  workspaceId: string;
  sessionId: string;
  path: string;
}

const FileResolveLocalResultSchema = z.object({
  resolvedPath: z.string(),
  exists: z.boolean(),
  sizeBytes: z.number().int().nonnegative().optional(),
  mimeType: z.string().optional(),
});
export type FileResolveLocalResult = z.infer<typeof FileResolveLocalResultSchema>;

export interface PreviewEndpointReportParams {
  workspaceId: string;
  sessionId: string;
  protocol: string;
  host: string;
  port: number;
  path?: string;
  devServerType?: string;
}

const PreviewEndpointReportResultSchema = z.object({
  accepted: z.boolean(),
  endpointId: z.string().optional(),
  previewUrl: z.string().optional(),
  reason: z.string().optional(),
});
export type PreviewEndpointReportResult = z.infer<typeof PreviewEndpointReportResultSchema>;

export interface PreviewEndpointStatusParams {
  workspaceId: string;
  sessionId: string;
}

const PreviewEndpointStatusResultSchema = z.object({
  active: z.boolean(),
  endpoints: z.array(
    z.object({
      endpointId: z.string(),
      protocol: z.string(),
      host: z.string(),
      port: z.number().int().positive(),
      path: z.string().optional(),
    })
  ),
});
export type PreviewEndpointStatusResult = z.infer<typeof PreviewEndpointStatusResultSchema>;

export interface PreviewEndpointRevokeParams {
  workspaceId: string;
  sessionId: string;
  endpointId?: string;
}

const PreviewEndpointRevokeResultSchema = z.object({ revoked: z.boolean() });
export type PreviewEndpointRevokeResult = z.infer<typeof PreviewEndpointRevokeResultSchema>;

export type AppServerPipeClientOptions = {
  endpoint?: string;
  dataDir?: string;
  metadataPath?: string;
  runnerToken?: string;
  invocationToken?: string;
  clientInstanceId?: string;
  capabilities?: string[];
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  pipeBusyMaxRetries?: number;
  pipeBusyInitialDelayMs?: number;
  resumeConnectionId?: string;
  lastAckId?: number;
  autoAckThreshold?: number;
  env?: NodeJS.ProcessEnv;
};

function resolveTargetEndpoint(options: AppServerPipeClientOptions): ParsedAppServerEndpoint {
  if (options.endpoint) {
    return parseAppServerEndpoint(options.endpoint, { allowBarePath: true });
  }
  const discovery = discoverAppServer({
    env: options.env,
    dataDir: options.dataDir,
    metadataPath: options.metadataPath,
  });
  if (discovery.status === 'incompatible') throw discovery.error;
  if (discovery.status === 'absent') {
    throw new AppServerDiscoveryError(
      'APP_SERVER_NOT_FOUND',
      `App-server metadata file not found: ${discovery.metadataPath}`
    );
  }
  return discovery.parsedEndpoint;
}

/** CLI `AgentRunner` client extending `@lody/shared/node/app-server-pipe`'s `AppServerPipeConnection`. */
export class AppServerPipeClient extends AppServerPipeConnection {
  readonly endpoint: ParsedAppServerEndpoint;

  private constructor(endpoint: ParsedAppServerEndpoint, state: AppServerPipeConnectionState) {
    super(state);
    this.endpoint = endpoint;
  }

  /** Connect over raw UDS / Windows Named Pipe and complete the 3-step `agent_runner` handshake. */
  static override async connect(
    options: AppServerPipeClientOptions = {}
  ): Promise<AppServerPipeClient> {
    const credentials = resolveRunnerCredentials({
      runnerToken: options.runnerToken,
      invocationToken: options.invocationToken,
      env: options.env,
    });
    const parsedEndpoint = resolveTargetEndpoint(options);
    const state = await AppServerPipeConnection.establishState({
      ipcPath: parsedEndpoint.ipcPath,
      endpoint: parsedEndpoint.endpoint,
      kind: parsedEndpoint.kind,
      role: 'agent_runner',
      token: credentials.runnerToken,
      invocationToken: credentials.invocationToken,
      clientInstanceId: options.clientInstanceId ?? `lody-cli-${process.pid}-${randomUUID()}`,
      capabilities: options.capabilities ?? [APP_PROTOCOL_NAME, APP_SERVER_TRANSPORT_RAW_PIPE_V1],
      clientName: 'lody-cli',
      clientVersion: cliVersion,
      resumeConnectionId: options.resumeConnectionId,
      lastAckId: options.lastAckId,
      connectTimeoutMs: options.connectTimeoutMs,
      requestTimeoutMs: options.requestTimeoutMs,
      pipeBusyMaxRetries: options.pipeBusyMaxRetries,
      pipeBusyInitialDelayMs: options.pipeBusyInitialDelayMs,
      autoAckThreshold: options.autoAckThreshold,
    });
    return new AppServerPipeClient(parsedEndpoint, state);
  }

  async machineRpc(
    params: MachineRpcParams,
    options?: { timeoutMs?: number }
  ): Promise<MachineRpcResult> {
    return await this.request('machine/rpc', params, {
      ...options,
      schema: MachineRpcResultSchema,
    });
  }

  async mcpInitialize(options?: { timeoutMs?: number }): Promise<unknown> {
    return await this.request('mcp/initialize', {}, options);
  }

  async mcpListTools(
    params: McpListToolsParams = {},
    options?: { timeoutMs?: number }
  ): Promise<McpListToolsResult> {
    return await this.request('mcp/list-tools', params, {
      ...options,
      schema: McpListToolsResultSchema,
    });
  }

  async mcpCallTool(
    params: McpCallToolParams,
    options?: { timeoutMs?: number }
  ): Promise<McpCallToolResult> {
    return await this.request('mcp/call-tool', params, {
      ...options,
      schema: McpCallToolResultSchema,
    });
  }

  async sessionCallTool(
    params: SessionCallToolParams,
    options?: { timeoutMs?: number }
  ): Promise<SessionCallToolResult> {
    return await this.request('session/call-tool', params, {
      ...options,
      schema: SessionCallToolResultSchema,
    });
  }

  async fileResolveLocal(
    params: FileResolveLocalParams,
    options?: { timeoutMs?: number }
  ): Promise<FileResolveLocalResult> {
    return await this.request('file/resolve-local', params, {
      ...options,
      schema: FileResolveLocalResultSchema,
    });
  }

  async previewEndpointReport(
    params: PreviewEndpointReportParams,
    options?: { timeoutMs?: number }
  ): Promise<PreviewEndpointReportResult> {
    return await this.request('preview-endpoint/report', params, {
      ...options,
      schema: PreviewEndpointReportResultSchema,
    });
  }

  async previewEndpointStatus(
    params: PreviewEndpointStatusParams,
    options?: { timeoutMs?: number }
  ): Promise<PreviewEndpointStatusResult> {
    return await this.request('preview-endpoint/status', params, {
      ...options,
      schema: PreviewEndpointStatusResultSchema,
    });
  }

  async previewEndpointRevoke(
    params: PreviewEndpointRevokeParams,
    options?: { timeoutMs?: number }
  ): Promise<PreviewEndpointRevokeResult> {
    return await this.request('preview-endpoint/revoke', params, {
      ...options,
      schema: PreviewEndpointRevokeResultSchema,
    });
  }
}

/** Resolve whether CLI requests should route to `lody-app-server` over the raw 18B pipe. */
export function resolveAppServerRoute(
  options: { env?: NodeJS.ProcessEnv; dataDir?: string; metadataPath?: string } = {}
):
  | { active: false }
  | { active: true; discovery: Extract<AppServerDiscoveryResult, { status: 'ready' }> } {
  const env = options.env ?? process.env;
  const explicit = isExplicitAppServerEnabled(env);
  const dataDir = resolveAppServerDataDir({ dataDir: options.dataDir, env });
  const discovery = discoverAppServer({ env, dataDir, metadataPath: options.metadataPath });

  if (explicit) {
    if (discovery.status === 'incompatible') throw discovery.error;
    if (discovery.status === 'absent') {
      throw new AppServerDiscoveryError(
        'APP_SERVER_NOT_FOUND',
        `LODY_USE_APP_SERVER is enabled, but app-server metadata was not found at ${discovery.metadataPath}`
      );
    }
    return { active: true, discovery };
  }

  if (discovery.status === 'absent') return { active: false };
  if (discovery.status === 'incompatible') {
    if (!hasLegacyDaemonSockets(dataDir, env)) throw discovery.error;
    return { active: false };
  }
  if (!hasLegacyDaemonSockets(dataDir, env) && Boolean(env[APP_SERVER_RUNNER_TOKEN_ENV]?.trim())) {
    return { active: true, discovery };
  }
  return { active: false };
}

/** Connect an `AgentRunner` pipe client, execute `fn`, and always close gracefully. */
export async function withAppServerPipeClient<T>(
  options: AppServerPipeClientOptions,
  fn: (client: AppServerPipeClient) => Promise<T>
): Promise<T> {
  const client = await AppServerPipeClient.connect(options);
  try {
    return await fn(client);
  } finally {
    await client.close('client_done').catch(() => {});
  }
}
