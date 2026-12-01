import { readAntigravityPromptUsage } from './antigravity-usage';
import { getCliNodeExecutable } from '@/lib/managed-daemon-release';
import { daemonLossObserver } from '@/lib/e2ee/client-loss-observer';
import type { LodyClientExtensionCapabilities, LodyWorktreeProject } from 'acp-extension-core';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import { performance } from 'perf_hooks';
import { Logger } from '@/utils/logger';
import * as acp from '@agentclientprotocol/sdk/unstable';
import { Effect, type Layer } from 'effect';
import {
  LODY_EXTENSION_METHODS,
  LODY_TOOL_NAMES,
  type LodyExtensionCapabilities,
  type LodyElicitationMeta,
  type LodyGoalCapability,
  type LodySessionActivityUpdate,
  type LodySubagentSnapshot,
  type RateLimitsGetRequest,
  type RateLimitsSnapshot,
  type SessionUsageUpdate,
  type LodyPromptSuggestion,
} from 'acp-extension-core';
import {
  ACPSessionId,
  MODEL_THOUGHT_LEVEL_META_KEY,
  type MachineId,
  type AcpConfigOptionValue,
  type AcpCommandSummary,
  type AcpSessionNotification,
  type AgentConfigCliType,
  type SessionGoalAction,
  type SessionGoalContent,
  type SessionTurnInputConfig,
  parseSessionNotification,
  SessionContextWindowUsage,
  SessionId,
  type WorkspaceId,
  type ModelInfo,
  parseAskUserQuestionElicitationRequest,
  buildAskUserQuestionElicitationResponse,
  formatMcpResolutionProblem,
  getServerNow,
  ACP_INIT_TIMEOUT_MS as DEFAULT_ACP_INIT_TIMEOUT_MS,
  ACP_NEW_SESSION_TIMEOUT_MS as DEFAULT_ACP_NEW_SESSION_TIMEOUT_MS,
} from '@lody/shared';
import {
  childSessionScope,
  rootSessionScope,
  type AgentProtocolVersion,
  type AgentSessionPorts,
  type DomainContentBlock,
  type DomainMcpServerConfig,
  type NegotiatedAgentCapabilities,
  type SessionActivitySnapshot,
  type SessionScope,
} from '@lody/shared/agent-domain';
import { getLodyMcpHttpEndpoint } from '@/mcp/lody-mcp-http-server';
import { buildLodyMcpHttpHeaders, type LodyMcpHttpEndpoint } from '@/mcp/lody-mcp-http-protocol';
import { TerminalManager, TerminalSpawnError } from '@/session/terminal-manager';
import { reportError } from 'src/utils/telemetry';
import { formatErrorMessage } from '@/utils/format-error';
import { LODY_AUTH_SITE_URL, LODY_AUTH_URL, LODY_SERVER_URL } from '@/utils/const';
import { startTraceSpan } from '@/utils/trace-span';
import { withSlowOperationWarning } from '@/utils/slow-operation-warning';
import {
  type AcpLauncher,
  type AcpSessionPath,
  captureAcpProtocolInitCompleted,
  captureAcpProtocolInitFailed,
  captureAcpSessionEstablished,
  captureAcpSessionEstablishFailed,
  captureAcpStartupCompleted,
  captureAcpStartupTimeout,
  classifyAcpProtocolReason,
} from './acp-analytics';
import { filterAcpConfigOptions } from './acp-config-option-filter';
import { summarizeNewSessionResponse } from './acp-session-response-summary';
import {
  readLegacySessionModelState,
  readSessionAvailableCommands,
  type LegacySessionModelState,
} from './acp-capability-normalization';
import {
  buildSteerRequestMeta,
  findActiveSteerConfigMismatch,
  parseAcknowledgedSteerCapability,
  parseSteerAppliedParams,
  type AcknowledgedSteerCapability,
} from './acknowledged-steer';
import type { SessionMcpCatalogSelector, SessionMcpMount } from './session-mcp-resolver';
import { WorkspaceSyncUnavailableError } from '@/lib/command-runtime';
import {
  getBuiltinToolPermissionOutcome,
  parseLodyExtensionCapabilities,
  parseLodyExtensionMessage,
} from './lody-acp-extension';
import {
  buildGoalPromptMeta,
  buildGoalSlashCommandText,
  resolveGoalActionTransport,
  type GoalActionTransport,
  type GoalPromptControl,
} from './goal-control';
import {
  decodeGoalFromSessionInfoMeta,
  decodeNoticeFromSessionInfoMeta,
  encodeSessionSetupExtensionMeta,
  resolveAuthoritativeSessionTitle,
} from './drivers/extensions/lody-meta-codec';
import { queryRateLimitsViaWire } from './drivers/extensions/rate-limits-port';
import { normalizeLodySessionUsageUpdate } from './drivers/extensions/usage-ledger-port';
import { negotiateWireDriverOnStream } from './drivers/negotiate-connection';
import type * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import {
  connectV1WireDriver,
  type V1WireConnection,
  type V1WireConnector,
} from './drivers/v1/v1-driver';
import { assembleV1SessionPorts } from './drivers/v1/v1-ports';
import {
  V1CodexRetryTracker,
  buildV1LegacyQuestionCompatMeta,
  getV1DevinClientCapabilitiesMeta,
  getV1GrokClientIdentifier,
  normalizeV1AntigravityToolNotification,
  shouldDropV1DevinSubagentInternalUpdate,
} from './drivers/v1/quirks/v1-provider-quirks';
import {
  upliftV1ContentBlock,
  upliftV1NegotiatedCapabilities,
  upliftV1SessionActivityUpdate,
  upliftV1SessionNotification,
} from './drivers/v1/v1-uplift-mapper';
import {
  connectV2WireDriver,
  type V2WireConnection,
  type V2WireConnector,
} from './drivers/v2/v2-driver';
import {
  asKnownV2,
  encodeDomainContentBlockToV2,
  mapV2AuthMethod,
  mapV2AvailableCommands,
  mapV2ConfigOptions,
  mapV2NegotiatedCapabilities,
  mapV2PermissionRequest,
  mapV2SessionNotification,
  mapV2StateUpdateToSnapshot,
  projectV2NotificationToLegacyNotifications,
  toLegacyConfigOptions,
} from './drivers/v2/v2-event-mapper';
import {
  assembleV2SessionPorts,
  encodeInitialConfigOptionsForV2,
  encodeMcpServersForV2,
} from './drivers/v2/v2-ports';
import { registerOutOfProcessLodyMcpOverAcp } from './drivers/v2/mcp-over-acp-bridge';
import {
  prefersV1ResumeOverLoad,
  resolveDefaultTerminalCapabilityEnabled,
  shouldResolveRealpathSessionCwd,
  usesLegacyV1ProtocolSetMode,
} from './profiles/provider-profiles';
import { AgentSessionRuntimeLegacy } from './runtime/legacy-facade';
import type { ProtocolVersionCacheStore } from './runtime/negotiator';
import { z } from 'zod';

export { AcpTimeoutError } from './runtime/legacy-facade';

function isNodeErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { readonly code?: unknown }).code === code
  );
}

function summarizeAcpConfigOptions(options: acp.SessionConfigOption[]): string {
  if (options.length === 0) {
    return 'none';
  }

  return options
    .slice(0, 12)
    .map((option) => `${option.id}:${option.category ?? 'uncategorized'}`)
    .join(',');
}

/**
 * The agent refused an acknowledged steer, which by the inject-or-refuse
 * contract proves the prompt never reached the live turn (Codex answers
 * `No active Codex turn to steer` once that turn has ended). The caller may
 * therefore re-send that user turn as an ordinary follow-up.
 */
export class AgentSteerNotDeliveredError extends Error {
  constructor(
    message: string,
    public override readonly cause?: unknown
  ) {
    super(message);
    this.name = 'AgentSteerNotDeliveredError';
  }
}

function isAcpAuthenticationRequired(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = 'code' in error ? (error as { code?: unknown }).code : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return code === -32000 && /authentication required/iu.test(message);
}

/**
 * JSON-RPC `invalid request` (-32600): the agent answered and declined the call.
 * Distinct from a plain `Error` (connection closed) or any other code, which
 * mean we never got a verdict.
 */
function isAcpInvalidRequestError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { readonly code?: unknown }).code === -32600
  );
}

function isAcpMethodNotFoundError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { readonly code?: unknown }).code === -32601
  );
}

export class AcpAuthenticationRequiredError extends Error {
  readonly code = -32000;
  readonly data: { readonly authMethods: readonly acp.AuthMethod[] };

  constructor(
    public readonly authMethods: readonly acp.AuthMethod[],
    options?: { cause?: unknown }
  ) {
    super('Authentication required', options);
    this.name = 'AcpAuthenticationRequiredError';
    this.data = { authMethods };
  }
}

function withAbort<T>(promise: Promise<T>, abortPromise?: Promise<never>): Promise<T> {
  if (!abortPromise) {
    return promise;
  }
  return Promise.race([promise, abortPromise]);
}

export type AcpStartupStageEvent =
  | { type: 'initialize_start' }
  | { type: 'initialize_end'; durationMs: number }
  | { type: 'new_session_start' }
  | { type: 'new_session_end'; durationMs: number };

export type AcpStartupTimeoutOptions = {
  initTimeoutMs?: number;
  newSessionTimeoutMs?: number;
  loadSessionTimeoutMs?: number;
  resumeSessionTimeoutMs?: number;
};

const LodyGoalSnapshotSchema = z.object({
  objective: z.string(),
  status: z.enum(['active', 'paused', 'blocked', 'limited', 'complete']),
  tokenBudget: z.number().nullable().optional(),
  tokensUsed: z.number().optional(),
  timeUsedSeconds: z.number().optional(),
  createdAtEpochSeconds: z.number().nonnegative().optional(),
  updatedAtEpochSeconds: z.number().nonnegative().optional(),
});

export type AgentSessionWarning = {
  message: string;
  source?: string;
};

export type SteerApplicationLease = {
  release: () => void;
};

export type SteerOutcome = 'applied' | 'not-applied' | 'unknown';

export type SteerOutcomeResult =
  | { outcome: 'applied'; application: SteerApplicationLease }
  | { outcome: 'not-applied'; error: unknown }
  | { outcome: 'unknown'; error: unknown };

export type SteerPromptRun = {
  completion: Promise<acp.PromptResponse | undefined>;
  outcome: Promise<SteerOutcomeResult>;
};

type SteerApplicationWaiter = {
  sessionId: ACPSessionId;
  applied: boolean;
  resolve: (lease: SteerApplicationLease) => void;
  reject: (error: unknown) => void;
  released: Promise<void>;
  release: () => void;
};

type ActivePromptCompletion = {
  sessionId: ACPSessionId;
  promise: Promise<acp.PromptResponse | undefined>;
};

export type ImageGenerationBeginEvent = {
  acpSessionId: ACPSessionId;
  callId: string;
};

export type ImageGenerationEndEvent = {
  acpSessionId: ACPSessionId;
  callId: string;
  status: string;
  revisedPrompt?: string;
  savedPath?: string;
  image?: {
    data: string;
    mimeType: string;
    uri?: string;
  };
};

const IMAGE_GENERATION_REVISED_PROMPT_PREFIX = 'Revised prompt: ';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function getStringField(
  record: Record<string, unknown>,
  keys: readonly string[]
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

function parseRawOutputRecord(rawOutput: unknown): Record<string, unknown> | undefined {
  if (isRecord(rawOutput)) {
    return rawOutput;
  }
  if (typeof rawOutput !== 'string' || rawOutput.length === 0) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(rawOutput);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function extractImageGenerationRawOutputFields(rawOutput: unknown): {
  revisedPrompt?: string;
  savedPath?: string;
  status?: string;
  imageData?: string;
} {
  const record = parseRawOutputRecord(rawOutput);
  if (!record) return {};

  return {
    revisedPrompt: getStringField(record, ['revisedPrompt', 'revised_prompt']),
    savedPath: getStringField(record, ['savedPath', 'saved_path']),
    status: getStringField(record, ['status']),
    imageData: getStringField(record, ['result']),
  };
}

/**
 * Extract image-generation metadata from the standard tool-call `content` array: a
 * tool_call / tool_call_update: a leading "Revised prompt: …" text block and
 * an image block whose `uri` is the on-disk saved path. `rawOutput` may carry
 * the same fields for clients that need the saved path without decoding content.
 */
function extractImageGenerationContentFields(content: unknown): {
  revisedPrompt?: string;
  savedPath?: string;
  image?: ImageGenerationEndEvent['image'];
} {
  if (!Array.isArray(content)) return {};
  let revisedPrompt: string | undefined;
  let savedPath: string | undefined;
  let image: ImageGenerationEndEvent['image'];
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'content') continue;
    const inner = block.content;
    if (!isRecord(inner)) continue;
    if (inner.type === 'text' && typeof inner.text === 'string') {
      if (
        revisedPrompt === undefined &&
        inner.text.startsWith(IMAGE_GENERATION_REVISED_PROMPT_PREFIX)
      ) {
        revisedPrompt = inner.text.slice(IMAGE_GENERATION_REVISED_PROMPT_PREFIX.length);
      }
    } else if (
      inner.type === 'image' &&
      typeof inner.data === 'string' &&
      inner.data.length > 0 &&
      typeof inner.mimeType === 'string' &&
      inner.mimeType.length > 0
    ) {
      const uri = typeof inner.uri === 'string' && inner.uri.length > 0 ? inner.uri : undefined;
      savedPath = uri ?? savedPath;
      image = {
        data: inner.data,
        mimeType: inner.mimeType,
        ...(uri ? { uri } : {}),
      };
    }
  }
  return { revisedPrompt, savedPath, image };
}

/**
 * Turns a loaded workspace MCP catalog into the servers this agent can mount.
 * Synchronous: everything that needs I/O already happened in the load phase.
 */
export interface AgentClientOptions {
  /** Resolve logical project identity only after worktreeProject capability negotiation. */
  resolveWorktreeProject?: () => Promise<LodyWorktreeProject>;
  resolveAdditionalDirectories?: (supported: boolean) => Promise<string[]>;
  sessionId: SessionId;
  workspaceId?: WorkspaceId;
  machineId?: MachineId;
  logger: Logger;
  terminalManager: TerminalManager;
  agentConfig?: {
    cliType: AgentConfigCliType;
    agentType: string;
  };
  /** Config selected before ACP session establishment. */
  modelId?: SessionTurnInputConfig['modelId'];
  configOptionValues?: SessionTurnInputConfig['configOptionValues'];
  /** Launcher family (npx/uvx/local) for ACP startup analytics; non-PII. */
  launcher?: AcpLauncher;
  /**
   * Overrides terminal capability advertisement. Builtin Grok defaults to false so its
   * adapter uses the native local runner; other agents default to true.
   */
  terminalEnabled?: boolean;
  /** Capability probe only: discover authentication methods without authenticating. */
  discoverAuthenticationMethods?: boolean;
  /** Capability probe only: prefer side-effect-free V2 `session/options` over `session/new`. */
  probeOptionsOnly?: boolean;
  /** Optional override for resolving the out-of-process `lody-mcp-http-host` endpoint. */
  mcpHttpEndpointOverride?: () => LodyMcpHttpEndpoint | null;
  onStartupStage?: (event: AcpStartupStageEvent) => void;
  onUpdateMessage(message: AcpSessionNotification): void;
  onRequestPermission(
    requestId: string,
    request: acp.RequestPermissionRequest
  ): Promise<acp.RequestPermissionResponse>;
  onUsageUpdate?(usage: SessionUsageUpdate, accountingId?: string): void;
  onContextWindowUsageUpdate?(usage: SessionContextWindowUsage): void;
  onRateLimitUpdate?(snapshot: RateLimitsSnapshot): void;
  onPromptSuggestion?(suggestion: LodyPromptSuggestion): void;
  onThreadGoalUpdated?(goal: SessionGoalContent): void;
  onThreadGoalCleared?(threadId: string): void;
  onSessionTitleUpdate?(title: string): void;
  onNativeWorkChanged?(work: NativeAgentWork): void;
  onAgentWarning?(warning: AgentSessionWarning): void;
  /**
   * Starts loading the workspace MCP catalog. Invoked BEFORE `initialize`, so
   * its remote sync overlaps process spawn and the handshake; the resolved
   * selector is applied once the agent has advertised its MCP capabilities.
   */
  loadExternalMcpServers?(): Promise<SessionMcpCatalogSelector>;
  /** The workspace MCP mount of the ACP session now active, once it is started or adopted. */
  onExternalMcpServersMounted?(mount: SessionMcpMount): void;
  onImageGenerationBegin?(event: ImageGenerationBeginEvent): void;
  onImageGenerationEnd?(event: ImageGenerationEndEvent): void;
  onWriteTextFile?(event: AcpWriteTextFileEvidence): void | Promise<void>;
  /** Optional V1 wire driver connector override for testing. */
  connectV1Driver?: V1WireConnector;
  /** Optional V2 wire driver connector override for testing. */
  connectV2Driver?: V2WireConnector;
  /** Force ACP v1 or v2 handshake selection when specified. */
  preferredProtocolVersion?: AgentProtocolVersion;
  /** Shared version cache store (`(agentIdentityKey, versionKey) -> 1 | 2`). */
  versionCache?: ProtocolVersionCacheStore;
  /** Resolved agent binary/package version key for `ProtocolVersionCache`. */
  agentVersionKey?: string;
  /** Optional stream factory invoked if a V2 handshake probe closes a single-use stream. */
  reconnectStream?: () => Promise<acp.Stream>;
  /** Optional Effect layer override (e.g. `TestClock`) for the L3 `AgentSessionRuntime`. */
  runtimeLayer?: Layer.Layer<never>;
}

/** See {@link AgentClient.getNativeWork}. */
export type NativeAgentWork = 'running' | 'background' | null;

export type AcpWriteTextFileEvidence = {
  readonly path: string;
  readonly oldText: string | null;
  readonly newText: string;
};

type V2TurnCompletionWaiter = {
  readonly sessionId: string;
  settledSnapshot: SessionActivitySnapshot | null;
  resolve: (snapshot: SessionActivitySnapshot) => void;
  reject: (error: unknown) => void;
};

export class AgentClient {
  private connection: V1WireConnection | V2WireConnection | null = null;
  private v1Connection: V1WireConnection | null = null;
  private v2Connection: V2WireConnection | null = null;
  private v2McpBridgeRegistration: v2.McpServerRegistration | null = null;
  private v2ActivitySnapshot: SessionActivitySnapshot | null = null;
  private readonly seenV2ToolCallIds = new Set<string>();
  private readonly childSessionParents = new Map<string, string>();
  private readonly v2TurnWaiters = new Set<V2TurnCompletionWaiter>();
  private readonly sessionRuntime: AgentSessionRuntimeLegacy;
  private ports: AgentSessionPorts | null = null;
  private negotiatedCapabilities: NegotiatedAgentCapabilities | null = null;
  private readonly codexRetryTracker: V1CodexRetryTracker;
  private lastSessionUpdateAtMs = Date.now();
  logger: Logger;
  private readonly terminalManager: TerminalManager;
  private readonly terminalEnabled: boolean;
  private acpSessionId: string | null = null;
  private supportsResume = false;
  private supportsLoadSession = false;
  private supportsHttpMcp = false;
  private supportsClose = false;
  private supportsDelete = false;
  private supportsFork = false;
  private supportsForkAtTurn = false;
  private agentInfo: acp.Implementation | undefined;
  /** `realpath` of the workdir, negotiated with Antigravity as the ACP `cwd`. */
  private antigravitySessionCwd: string | null = null;
  private lodyExtensionCapabilities: LodyExtensionCapabilities = {};
  private readonly subagentSnapshots = new Map<string, LodySubagentSnapshot>();
  /** Latest Core activity level, kept with the ACP session it describes. */
  private nativeActivity: LodySessionActivityUpdate | null = null;
  private readonly devinSubagentTaskIds = new Set<string>();
  /** Edit-and-resend candidates' MCP mounts, applied only when one is adopted. */
  private readonly preparedMcpMounts = new WeakMap<acp.NewSessionResponse, SessionMcpMount>();
  private worktreeProject?: LodyWorktreeProject;
  private additionalDirectories: string[] = [];
  private authMethods: acp.AuthMethod[] = [];
  private authenticationRequired = false;
  private acknowledgedSteerCapability: AcknowledgedSteerCapability | null = null;
  private readonly steerApplicationWaiters = new Map<string, SteerApplicationWaiter>();
  private steerApplicationBarrier: Promise<void> | null = null;
  private activePromptCompletion: ActivePromptCompletion | null = null;
  private readonly pendingPrompts = new Set<Promise<unknown>>();
  private sessionWorkdir: string | null = null;
  private agentMcpCapabilities: acp.McpCapabilities | undefined;
  /** Session config options returned by the agent; the source of model/mode choices and names. */
  private configOptions: acp.SessionConfigOption[] = [];
  private availableCommands: AcpCommandSummary[] | undefined;
  private readonly configOptionsListeners = new Set<() => void>();
  /** Desired config retained across same-client replacement sessions. */
  private readonly configOptionValues: NonNullable<SessionTurnInputConfig['configOptionValues']>;
  /** Legacy top-level `models` state proves that `session/set_model` is supported. */
  private legacySessionModelState: LegacySessionModelState | null = null;
  public currentModel?: ModelInfo;
  private latestCapacityObservation: RateLimitsSnapshot | undefined;
  private latestContextObservation: SessionContextWindowUsage | undefined;
  getAutomationObservations() {
    return { capacity: this.latestCapacityObservation, context: this.latestContextObservation };
  }
  /**
   * Tool-call IDs identified by the canonical Lody tool name. We need this so the
   * follow-up `tool_call_update` notifications — which never repeat the title —
   * can still be recognized and routed through the upload pipeline.
   */
  private imageGenerationToolCallIds = new Set<string>();

  constructor(private options: AgentClientOptions) {
    this.logger = options.logger;
    this.terminalManager = options.terminalManager;
    this.terminalEnabled = resolveDefaultTerminalCapabilityEnabled(
      options.agentConfig,
      options.terminalEnabled
    );
    this.configOptionValues = { ...(options.configOptionValues ?? {}) };
    this.sessionRuntime = new AgentSessionRuntimeLegacy({
      lodySessionId: options.sessionId,
      diagnostics: {
        debug: (message) => this.logger.debug(message),
        warn: (message) => this.logger.warn(message),
        onTransportFailureFinal: (operationName, error) => {
          void reportError(
            `agent-client:${operationName}`,
            error instanceof Error ? error : new Error(String(error))
          );
        },
      },
      ...(options.runtimeLayer ? { extraLayer: options.runtimeLayer } : {}),
    });
    this.codexRetryTracker = new V1CodexRetryTracker(
      () => this.isCodexAgent(),
      (synthetic) => this.options.onUpdateMessage(synthetic)
    );
  }

  /** Negotiated ACP protocol version (`2` or `1`) once connected. */
  getProtocolVersion(): AgentProtocolVersion | null {
    return this.connection?.protocolVersion ?? null;
  }

  private resolveV1Connection(): V1WireConnection | null {
    if (this.v2Connection) return null;
    return this.v1Connection ?? (this.connection as V1WireConnection | null);
  }

  /** Assembled protocol-agnostic `AgentSessionPorts` for the active session, once initialized. */
  getSessionPorts(): AgentSessionPorts | null {
    return this.ports;
  }

  /** Uplifted `NegotiatedAgentCapabilities` from handshake negotiation. */
  getNegotiatedCapabilities(): NegotiatedAgentCapabilities | null {
    return this.negotiatedCapabilities;
  }

  /** Access the underlying L3 `AgentSessionRuntimeLegacy` facade. */
  getSessionRuntime(): AgentSessionRuntimeLegacy {
    return this.sessionRuntime;
  }

  /** Unblock-before-join teardown of the L3 `AgentSessionRuntime`. */
  async shutdownRuntime(): Promise<void> {
    const conn = this.connection;
    await this.sessionRuntime.shutdown(
      conn
        ? {
            drainBudgetMs: 250,
            closeWireTransport: () =>
              Effect.sync(() => {
                conn.close();
              }),
          }
        : undefined
    );
  }

  private describePromptDiagnosticContext(): string {
    const agentConfig = this.options.agentConfig;
    return `cliType=${agentConfig?.cliType ?? 'unknown'} agentType=${
      agentConfig?.agentType ?? 'unknown'
    } currentModel=${this.currentModel?.modelId ?? 'none'} configOptions=${summarizeAcpConfigOptions(
      this.configOptions
    )}`;
  }

  private buildBuiltinMcpServers(workdir: string): acp.McpServer[] {
    if (!this.options.workspaceId || !this.options.machineId) {
      return [];
    }

    // Agents that advertise `mcpCapabilities.http` use the shared MCP HTTP
    // host (one subprocess per daemon): same tool surface, instead of a full
    // per-session CLI Node subprocess that only proxies back to the daemon.
    // Anything else (and a daemon whose host is down or gave up) keeps the
    // stdio entry below.
    if (this.supportsHttpMcp) {
      const endpoint = getLodyMcpHttpEndpoint();
      if (endpoint) {
        return [
          {
            type: 'http',
            name: 'lody',
            url: endpoint.url,
            headers: buildLodyMcpHttpHeaders(endpoint, {
              sessionId: this.options.sessionId,
              workspaceId: this.options.workspaceId,
              machineId: this.options.machineId,
              workdir,
            }),
          },
        ];
      }
    }

    const cliEntrypoint = process.argv[1];
    if (!cliEntrypoint) {
      return [];
    }
    const env = [
      { name: 'LODY_MCP_SESSION_ID', value: this.options.sessionId },
      { name: 'LODY_MCP_WORKSPACE_ID', value: this.options.workspaceId },
      { name: 'LODY_MCP_MACHINE_ID', value: this.options.machineId },
      { name: 'LODY_MCP_WORKDIR', value: workdir },
    ];

    // ACP MCP config is an explicit environment allowlist. The MCP subprocess
    // invokes normal CLI services, so forward their public deployment endpoints
    // while keeping credentials out of the agent-visible server config.
    for (const [name, value] of [
      ['LODY_PLATFORM', process.env.LODY_PLATFORM],
      ['LODY_DATA_DIR', process.env.LODY_DATA_DIR],
      ['LODY_MCP_SOCKET_PATH', process.env.LODY_MCP_SOCKET_PATH],
      ['LODY_AUTH_URL', LODY_AUTH_URL],
      ['LODY_AUTH_SITE_URL', LODY_AUTH_SITE_URL],
      ['LODY_SERVER_URL', LODY_SERVER_URL],
    ] as const) {
      const normalized = value?.trim();
      if (normalized) {
        env.push({ name, value: normalized });
      }
    }

    if (process.env.ELECTRON_RUN_AS_NODE) {
      env.push({
        name: 'ELECTRON_RUN_AS_NODE',
        value: process.env.ELECTRON_RUN_AS_NODE,
      });
    }

    return [
      {
        name: 'lody',
        command: getCliNodeExecutable(),
        args: [cliEntrypoint, '__internal', 'lody-mcp-server'],
        env,
      },
    ];
  }

  private async buildMcpServers(
    workdir: string,
    externalLoad: Promise<SessionMcpCatalogSelector> | undefined
  ): Promise<{ servers: acp.McpServer[]; mount?: SessionMcpMount }> {
    const builtin = this.buildBuiltinMcpServers(workdir);
    if (!externalLoad) {
      return { servers: builtin };
    }

    try {
      const select = await externalLoad.catch((error: unknown) => {
        if (error instanceof WorkspaceSyncUnavailableError && this.options.loadExternalMcpServers) {
          // The initial bounded wait overlaps initialize. The daemon may have
          // caught up since it expired; recheck once at the actual use point.
          return this.options.loadExternalMcpServers();
        }
        throw error;
      });
      const external = select({
        http: this.agentMcpCapabilities?.http === true,
      });
      for (const message of external.warnings ?? []) {
        this.options.onAgentWarning?.({ message, source: 'configWarning' });
      }
      for (const problem of external.problems) {
        this.options.onAgentWarning?.({
          message: formatMcpResolutionProblem(problem),
          source: 'configWarning',
        });
      }
      return {
        servers: [...builtin, ...(external.servers as acp.McpServer[])],
        ...(external.mount ? { mount: external.mount } : {}),
      };
    } catch (error) {
      // A second cold result must leave initialization retryable, before any
      // provider session or Prompt can be created with a false empty selection.
      if (error instanceof WorkspaceSyncUnavailableError) throw error;
      const message = `Workspace MCP servers could not be loaded (${formatErrorMessage(
        error
      )}). The agent started with only the built-in Lody server.`;
      this.logger.debug(`[${this.options.sessionId}] ${message}`);
      this.options.onAgentWarning?.({ message, source: 'configWarning' });
      return { servers: builtin, mount: { fingerprint: undefined, authRevisions: {} } };
    }
  }

  async requestPermission(
    params: acp.RequestPermissionRequest
  ): Promise<acp.RequestPermissionResponse> {
    this.ensureSessionMatch(params.sessionId as ACPSessionId);
    if (!this.isKnownSubagentInteraction(params._meta)) {
      return { outcome: { outcome: 'cancelled' } };
    }
    const requestId = randomUUID();
    this.logger.debug(
      `[${this.options.sessionId}] Requesting permission for tool call ${params.toolCall.toolCallId}`
    );
    return this.options.onRequestPermission(requestId, params);
  }

  /**
   * Supported agents surface questions as an ACP form elicitation rather than
   * a permission request. Bridge them onto the existing
   * AskUserQuestion permission flow: parse the form back into question metadata,
   * synthesize the permission request the UI already renders, then fold the
   * user's answers back into the elicitation response. Url-mode and non-question
   * forms (e.g. arbitrary MCP elicitations) are declined — we only advertise
   * form elicitation to re-enable AskUserQuestion.
   */
  async unstable_createElicitation(
    params: acp.CreateElicitationRequest
  ): Promise<acp.CreateElicitationResponse> {
    if (!this.isKnownSubagentInteraction(params._meta)) return { action: 'decline' };
    const elicitation = parseAskUserQuestionElicitationRequest(
      params,
      this.isAntigravityServer() ? 'antigravity' : undefined
    );
    if (!elicitation) {
      this.logger.debug(
        `[${this.options.sessionId}] Declining unsupported elicitation (mode=${(params as { mode?: unknown }).mode})`
      );
      return { action: 'decline' };
    }

    const sessionId = (params as { sessionId?: unknown }).sessionId;
    if (typeof sessionId !== 'string') {
      return { action: 'decline' };
    }
    this.ensureSessionMatch(sessionId as ACPSessionId);

    const toolCallId =
      typeof (params as { toolCallId?: unknown }).toolCallId === 'string'
        ? ((params as { toolCallId?: string }).toolCallId as string)
        : undefined;
    const requestId = randomUUID();
    const firstQuestion = elicitation.meta.questions[0];
    const autoResolveAt =
      typeof elicitation.autoResolutionMs === 'number' &&
      Number.isFinite(elicitation.autoResolutionMs)
        ? getServerNow() + Math.max(0, elicitation.autoResolutionMs)
        : undefined;
    const autoResolveAtEpochSeconds =
      autoResolveAt === undefined ? undefined : Math.floor(autoResolveAt / 1000);
    const lodyElicitation = {
      version: 1,
      questions: elicitation.meta.questions,
      ...(autoResolveAtEpochSeconds !== undefined ? { autoResolveAtEpochSeconds } : {}),
    } satisfies LodyElicitationMeta;
    const legacyQuestionMeta = buildV1LegacyQuestionCompatMeta(
      this.options.agentConfig,
      elicitation,
      autoResolveAt
    );
    const syntheticRequest: acp.RequestPermissionRequest = {
      sessionId,
      toolCall: {
        toolCallId: toolCallId ?? requestId,
        title: firstQuestion?.question ?? 'Answer question',
        // Mirrors how acp-extension-claude reports the AskUserQuestion tool call.
        kind: 'think',
        status: 'pending',
        rawInput: { questions: elicitation.meta.questions },
      },
      options: [
        { kind: 'allow_once', name: 'Submit answers', optionId: 'answer' },
        { kind: 'reject_once', name: 'Cancel', optionId: 'cancel' },
      ],
      _meta: {
        lody: {
          elicitation: lodyElicitation,
        },
        ...legacyQuestionMeta,
      },
    };

    this.logger.debug(
      `[${this.options.sessionId}] Bridging AskUserQuestion elicitation (toolCallId=${toolCallId ?? '<none>'}, questions=${elicitation.meta.questions.length})`
    );
    const response = await this.options.onRequestPermission(requestId, syntheticRequest);
    return buildAskUserQuestionElicitationResponse(elicitation, response);
  }
  async sessionUpdate(params: acp.SessionNotification) {
    const applicationBarrier = this.steerApplicationBarrier;
    if (applicationBarrier) {
      await applicationBarrier;
    }
    if (
      this.acpSessionId !== null &&
      (params.sessionId as unknown as string) !== this.acpSessionId
    ) {
      this.logger.debug(
        `[${this.options.sessionId}] Dropping update for detached ACP session: ${params.sessionId}`
      );
      return;
    }
    this.lastSessionUpdateAtMs = Date.now();

    const rawUpdate = params.update as {
      readonly sessionUpdate: string;
      readonly toolCallId?: unknown;
      readonly _meta?: Record<string, unknown> | null;
    };
    if (shouldDropV1DevinSubagentInternalUpdate(rawUpdate, this.devinSubagentTaskIds)) {
      return;
    }

    if (this.handleUsageUpdate(params.update)) {
      return;
    }

    const notification = normalizeV1AntigravityToolNotification(
      parseSessionNotification(params),
      this.isAntigravityServer()
    );

    if (notification.update.sessionUpdate === 'available_commands_update') {
      this.availableCommands = notification.update.availableCommands.map(
        ({ name, description }) => ({
          name,
          description: description ?? undefined,
        })
      );
    }

    if (notification.update.sessionUpdate === 'config_option_update') {
      this.applyConfigOptionsState(notification.update.configOptions, true);
    }

    this.handleGoalSessionInfoUpdate(notification);
    this.handleCodexWarningSessionInfoUpdate(notification);
    this.handleAgentSessionTitleUpdate(notification);

    if (this.codexRetryTracker.handleSessionInfoRetry(notification)) {
      return;
    }
    this.codexRetryTracker.checkRecovery(notification);

    if (this.handleImageGenerationNotification(notification)) {
      return;
    }

    const uplifted = upliftV1SessionNotification(notification);
    if (uplifted.length > 0) {
      await this.sessionRuntime.ingestEvents(uplifted);
    }

    this.options.onUpdateMessage(notification);
    return;
  }

  private handleGoalSessionInfoUpdate(notification: AcpSessionNotification): void {
    if (notification.update.sessionUpdate !== 'session_info_update') {
      return;
    }
    const decoded = decodeGoalFromSessionInfoMeta(
      notification.sessionId,
      notification.update._meta as Record<string, unknown> | null | undefined
    );
    switch (decoded.kind) {
      case 'absent':
        return;
      case 'invalid':
        this.logger.debug(
          `[${this.options.sessionId}] Dropping invalid Lody goal session info: ${decoded.message}`
        );
        return;
      case 'cleared':
        this.options.onThreadGoalCleared?.(decoded.threadId);
        return;
      case 'updated':
        this.options.onThreadGoalUpdated?.(decoded.goal);
        return;
    }
  }

  /**
   * Forward structured notices so the host can record warnings without adding
   * provider diagnostics to persisted agent text.
   */
  private handleCodexWarningSessionInfoUpdate(notification: AcpSessionNotification): void {
    if (notification.update.sessionUpdate !== 'session_info_update') {
      return;
    }
    const notice = decodeNoticeFromSessionInfoMeta(
      notification.update._meta as Record<string, unknown> | null | undefined
    );
    if (notice && (notice.level === 'warning' || notice.level === 'error')) {
      this.options.onAgentWarning?.({
        message: notice.message,
        ...(notice.source ? { source: notice.source } : {}),
      });
    }
  }

  private handleImageGenerationNotification(notification: AcpSessionNotification): boolean {
    const update = notification.update;
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') {
      return false;
    }
    const callId = update.toolCallId;
    if (typeof callId !== 'string' || callId.length === 0) return false;

    const isBegin = update.sessionUpdate === 'tool_call';
    const lodyMeta = isRecord(update._meta?.lody) ? update._meta.lody : undefined;
    const isCanonicalImageGeneration = lodyMeta?.toolName === LODY_TOOL_NAMES.imageGeneration;
    const isTracked = this.imageGenerationToolCallIds.has(callId);
    if (isBegin) {
      if (!isCanonicalImageGeneration) return false;
    } else if (!isTracked) {
      return false;
    }

    const acpSessionId = (notification.sessionId ?? this.acpSessionId) as ACPSessionId | null;
    if (!acpSessionId || !this.isCurrentAcpSession(acpSessionId)) {
      this.logger.debug(
        `[${this.options.sessionId}] Dropping image generation notification for mismatched ACP session: ${acpSessionId}`
      );
      // Still suppress so the inline base64 doesn't leak into history.
      return true;
    }

    const rawOutput = (update as { rawOutput?: unknown }).rawOutput;
    const rawFields = extractImageGenerationRawOutputFields(rawOutput);
    const status = typeof update.status === 'string' ? update.status : rawFields.status;
    const isTerminalStatus = status === 'completed' || status === 'failed';

    if (isBegin && !isTracked) {
      this.imageGenerationToolCallIds.add(callId);
      this.options.onImageGenerationBegin?.({ acpSessionId, callId });
    }

    // Publish status on begin as well as updates, even when content is omitted.
    // This callback also carries in-progress state; it must not depend on the
    // history schema manufacturing an empty content list.
    if (status) {
      const contentFields = extractImageGenerationContentFields(update.content);
      const image =
        contentFields.image ??
        (rawFields.imageData
          ? {
              data: rawFields.imageData,
              mimeType: 'image/png',
              ...(rawFields.savedPath ? { uri: rawFields.savedPath } : {}),
            }
          : undefined);
      this.options.onImageGenerationEnd?.({
        acpSessionId,
        callId,
        status,
        revisedPrompt: contentFields.revisedPrompt ?? rawFields.revisedPrompt,
        savedPath: contentFields.savedPath ?? rawFields.savedPath,
        ...(image ? { image } : {}),
      });
    }

    if (isTerminalStatus) {
      this.imageGenerationToolCallIds.delete(callId);
    }

    return true;
  }

  private handleUsageUpdate(update: unknown): boolean {
    if (!isUsageUpdate(update)) {
      return false;
    }

    const size = typeof update.size === 'number' ? update.size : null;
    const used = typeof update.used === 'number' ? update.used : null;
    if (
      size !== null &&
      used !== null &&
      Number.isFinite(size) &&
      Number.isFinite(used) &&
      size >= 0 &&
      used >= 0
    ) {
      this.latestContextObservation = { size, used };
      this.options.onContextWindowUsageUpdate?.({ size, used });
    }
    return true;
  }

  private resolveV2SessionScope = (wireSessionId: string): SessionScope => {
    const parentId = this.childSessionParents.get(wireSessionId);
    if (parentId && parentId !== wireSessionId) {
      return childSessionScope(this.resolveV2SessionScope(parentId), wireSessionId);
    }
    return rootSessionScope(wireSessionId);
  };

  private isAcceptedV2SessionId(wireSessionId: string): boolean {
    if (this.acpSessionId === null) {
      return true;
    }
    return wireSessionId === this.acpSessionId || this.childSessionParents.has(wireSessionId);
  }

  private convertAcpMcpServersToDomain(
    servers: readonly acp.McpServer[]
  ): readonly DomainMcpServerConfig[] {
    const out: DomainMcpServerConfig[] = [];
    for (const s of servers) {
      if ('type' in s && s.type === 'http') {
        out.push({
          type: 'http',
          name: s.name,
          url: s.url,
          headers: (s.headers ?? []).map((h) => ({ name: h.name, value: h.value })),
        });
      } else if ('type' in s && s.type === 'sse') {
        out.push({
          type: 'sse',
          name: s.name,
          url: s.url,
          headers: (s.headers ?? []).map((h) => ({ name: h.name, value: h.value })),
        });
      } else if ('command' in s) {
        if (s.name === 'lody' && !this.supportsHttpMcp && this.v2McpBridgeRegistration !== null) {
          out.push({
            type: 'acp',
            name: this.v2McpBridgeRegistration.declaration.name,
            serverId: this.v2McpBridgeRegistration.declaration.serverId,
          });
          continue;
        }
        out.push({
          type: 'stdio',
          name: s.name,
          command: s.command,
          args: s.args ?? [],
          env: (s.env ?? []).map((e) => ({ name: e.name, value: e.value })),
        });
      }
    }
    return out;
  }

  private mapV2AvailableCommandsSummary(
    rawCommands: readonly v2.AvailableCommand[]
  ): AcpCommandSummary[] {
    return mapV2AvailableCommands(rawCommands).map((cmd) => ({
      name: cmd.name,
      ...(cmd.description ? { description: cmd.description } : {}),
      ...(cmd.kind === 'skill' ? { kind: 'skill' as const } : {}),
      ...(cmd.inputHint ? { inputHint: cmd.inputHint } : {}),
    }));
  }

  private expandLeadingSlashSkillBlocks(
    blocks: readonly DomainContentBlock[]
  ): readonly DomainContentBlock[] {
    if (!this.negotiatedCapabilities?.promptContent.skillBlock || blocks.length === 0) {
      return blocks;
    }
    const first = blocks[0];
    if (!first || first.type !== 'text') {
      return blocks;
    }
    const match = /^\s*\/([^\s]+)(?:\s+([\s\S]*))?$/u.exec(first.text);
    if (!match) {
      return blocks;
    }
    const rawSkillToken = match[1];
    const trailingArgs = match[2];
    if (!rawSkillToken) {
      return blocks;
    }
    const matchedSkill = this.availableCommands?.find(
      (cmd) =>
        cmd.kind === 'skill' && (cmd.name === rawSkillToken || cmd.name === `/${rawSkillToken}`)
    );
    if (!matchedSkill) {
      return blocks;
    }
    const normalizedSkillName = matchedSkill.name.replace(/^\//u, '');
    const expandedHead: DomainContentBlock[] = [
      { type: 'skill', name: normalizedSkillName },
      ...(trailingArgs !== undefined && trailingArgs.trim().length > 0
        ? [{ type: 'text' as const, text: trailingArgs }]
        : []),
    ];
    return [...expandedHead, ...blocks.slice(1)];
  }

  private async v2SessionUpdate(params: v2.UpdateSessionNotification): Promise<void> {
    const applicationBarrier = this.steerApplicationBarrier;
    if (applicationBarrier) {
      await applicationBarrier;
    }
    if (!this.isAcceptedV2SessionId(params.sessionId)) {
      this.logger.debug(
        `[${this.options.sessionId}] Dropping V2 update for detached ACP session: ${params.sessionId}`
      );
      return;
    }
    this.lastSessionUpdateAtMs = Date.now();

    const isRootSession = this.acpSessionId === null || params.sessionId === this.acpSessionId;
    const update = asKnownV2(params.update);

    if (update.sessionUpdate === 'subagent_update') {
      this.childSessionParents.set(update.sessionId, params.sessionId);
    }

    const domainEvents = mapV2SessionNotification(params, this.resolveV2SessionScope);
    if (domainEvents.length > 0) {
      await this.sessionRuntime.ingestEvents(domainEvents);
    }

    if (isRootSession) {
      if (update.sessionUpdate === 'state_update') {
        const previousWork = this.getNativeWork();
        const snapshot = mapV2StateUpdateToSnapshot(update);
        this.v2ActivitySnapshot = snapshot;
        const currentWork = this.getNativeWork();
        if (previousWork !== currentWork) {
          this.options.onNativeWorkChanged?.(currentWork);
        }
        if (snapshot.state === 'idle') {
          for (const waiter of [...this.v2TurnWaiters]) {
            if (waiter.sessionId === params.sessionId) {
              waiter.settledSnapshot = snapshot;
              waiter.resolve(snapshot);
            }
          }
        }
        return;
      }

      if (update.sessionUpdate === 'usage_update') {
        this.handleUsageUpdate(update);
        return;
      }

      if (update.sessionUpdate === 'notice') {
        if (update.severity === 'warning' || update.severity === 'error') {
          const message = update.description
            ? `${update.title}: ${update.description}`
            : update.title;
          this.options.onAgentWarning?.({ message, source: 'agentNotice' });
        }
        return;
      }

      if (update.sessionUpdate === 'prompt_suggestions_update') {
        const suggestions = update.suggestions
          .map((s) =>
            s.prompt
              .map(asKnownV2)
              .filter(
                (
                  b
                ): b is Extract<ReturnType<typeof asKnownV2<v2.ContentBlock>>, { type: 'text' }> =>
                  b.type === 'text'
              )
              .map((b) => b.text)
              .join('')
              .trim()
          )
          .filter((t) => t.length > 0);
        this.options.onPromptSuggestion?.({
          sessionId: params.sessionId,
          result: {
            type: 'completed',
            text: suggestions[0] ?? null,
          },
        });
        return;
      }

      if (update.sessionUpdate === 'available_commands_update') {
        this.availableCommands = this.mapV2AvailableCommandsSummary(update.availableCommands);
      }

      if (update.sessionUpdate === 'config_option_update') {
        this.applyConfigOptionsState(
          toLegacyConfigOptions(update.configOptions) as unknown as acp.SessionConfigOption[],
          true
        );
      }
    }

    const projected = projectV2NotificationToLegacyNotifications(params, this.seenV2ToolCallIds);
    for (const notification of projected) {
      if (isRootSession) {
        this.handleGoalSessionInfoUpdate(notification);
        this.handleCodexWarningSessionInfoUpdate(notification);
        this.handleAgentSessionTitleUpdate(notification);
        if (this.handleImageGenerationNotification(notification)) {
          continue;
        }
      }
      this.options.onUpdateMessage(notification);
    }
  }

  private async v2RequestPermission(
    params: v2.RequestPermissionRequest,
    signal: AbortSignal
  ): Promise<v2.RequestPermissionResponse> {
    if (!this.isAcceptedV2SessionId(params.sessionId) || signal.aborted) {
      return { outcome: { outcome: 'cancelled' } };
    }
    const requestId = randomUUID();
    const mapped = mapV2PermissionRequest(requestId, params, this.resolveV2SessionScope);
    if (mapped.toolUpsertEvent) {
      await this.sessionRuntime.ingestEvents([mapped.toolUpsertEvent]);
    }

    const knownSubject = params.subject ? asKnownV2(params.subject) : undefined;
    const toolCall: acp.RequestPermissionRequest['toolCall'] =
      knownSubject?.type === 'tool_call'
        ? {
            toolCallId: knownSubject.toolCall.toolCallId,
            title: knownSubject.toolCall.title ?? params.title,
            ...(knownSubject.toolCall.kind
              ? { kind: knownSubject.toolCall.kind as acp.ToolKind }
              : {}),
            ...(knownSubject.toolCall.status
              ? { status: knownSubject.toolCall.status as acp.ToolCallStatus }
              : {}),
            ...(knownSubject.toolCall.rawInput !== undefined
              ? { rawInput: knownSubject.toolCall.rawInput }
              : {}),
          }
        : knownSubject?.type === 'command'
          ? {
              toolCallId: knownSubject.toolCallId ?? requestId,
              title: params.title,
              kind: 'execute',
              status: 'pending',
              rawInput: { command: knownSubject.command, cwd: knownSubject.cwd },
            }
          : {
              toolCallId: requestId,
              title: params.title,
              kind: 'other',
              status: 'pending',
            };

    const legacyRequest: acp.RequestPermissionRequest = {
      sessionId: (this.acpSessionId ?? params.sessionId) as acp.SessionId,
      toolCall,
      options: params.options.map((opt) => ({
        optionId: opt.optionId,
        name: opt.name,
        kind: opt.kind as acp.PermissionOptionKind,
        ...(isRecord(opt._meta) ? { _meta: opt._meta } : {}),
      })),
      ...(isRecord(params._meta) ? { _meta: params._meta } : {}),
    };

    const abortRace = new Promise<v2.RequestPermissionResponse>((resolve) => {
      if (signal.aborted) {
        resolve({ outcome: { outcome: 'cancelled' } });
        return;
      }
      signal.addEventListener('abort', () => resolve({ outcome: { outcome: 'cancelled' } }), {
        once: true,
      });
    });

    const response = await Promise.race([
      this.options.onRequestPermission(requestId, legacyRequest),
      abortRace,
    ]);
    return response as v2.RequestPermissionResponse;
  }

  private async v2CreateElicitation(
    params: v2.CreateElicitationRequest,
    signal: AbortSignal
  ): Promise<v2.CreateElicitationResponse> {
    if (signal.aborted) return { action: 'cancel' };
    const elicitation = parseAskUserQuestionElicitationRequest(params as never);
    if (!elicitation) {
      return { action: 'decline' };
    }
    const rawSessionId = (params as { sessionId?: unknown }).sessionId;
    if (typeof rawSessionId !== 'string' || !this.isAcceptedV2SessionId(rawSessionId)) {
      return { action: 'decline' };
    }
    const requestId = randomUUID();
    const toolCallId =
      typeof (params as { toolCallId?: unknown }).toolCallId === 'string'
        ? ((params as { toolCallId?: string }).toolCallId as string)
        : undefined;
    const firstQuestion = elicitation.meta.questions[0];
    const autoResolveAt =
      typeof elicitation.autoResolutionMs === 'number' &&
      Number.isFinite(elicitation.autoResolutionMs)
        ? getServerNow() + Math.max(0, elicitation.autoResolutionMs)
        : undefined;
    const autoResolveAtEpochSeconds =
      autoResolveAt === undefined ? undefined : Math.floor(autoResolveAt / 1000);
    const lodyElicitation = {
      version: 1,
      questions: elicitation.meta.questions,
      ...(autoResolveAtEpochSeconds !== undefined ? { autoResolveAtEpochSeconds } : {}),
    } satisfies LodyElicitationMeta;

    const syntheticRequest: acp.RequestPermissionRequest = {
      sessionId: (this.acpSessionId ?? rawSessionId) as acp.SessionId,
      toolCall: {
        toolCallId: toolCallId ?? requestId,
        title: firstQuestion?.question ?? 'Answer question',
        kind: 'think',
        status: 'pending',
        rawInput: { questions: elicitation.meta.questions },
      },
      options: [
        { kind: 'allow_once', name: 'Submit answers', optionId: 'answer' },
        { kind: 'reject_once', name: 'Cancel', optionId: 'cancel' },
      ],
      _meta: {
        'ai.lody/elicitation': lodyElicitation,
        lody: { elicitation: lodyElicitation },
      },
    };

    const abortRace = new Promise<v2.CreateElicitationResponse>((resolve) => {
      if (signal.aborted) {
        resolve({ action: 'cancel' });
        return;
      }
      signal.addEventListener('abort', () => resolve({ action: 'cancel' }), { once: true });
    });

    const answerPromise = this.options
      .onRequestPermission(requestId, syntheticRequest)
      .then(
        (res) =>
          buildAskUserQuestionElicitationResponse(elicitation, res) as v2.CreateElicitationResponse
      );

    return await Promise.race([answerPromise, abortRace]);
  }

  isCreated(): boolean {
    return !!this.connection;
  }

  supportsAcknowledgedSteer(): boolean {
    return this.v2Connection !== null || this.acknowledgedSteerCapability !== null;
  }

  getAuthMethods(): readonly acp.AuthMethod[] {
    return this.authMethods;
  }

  isAuthenticationRequired(): boolean {
    return this.authenticationRequired;
  }

  getAcknowledgedSteerCapability(): AcknowledgedSteerCapability | null {
    return this.acknowledgedSteerCapability;
  }

  findSteerConfigMismatch(
    input: SessionTurnInputConfig,
    activeTurnInputConfig?: SessionTurnInputConfig
  ): string | null {
    return findActiveSteerConfigMismatch(
      input,
      this.configOptions,
      this.currentModel?.modelId,
      activeTurnInputConfig
    );
  }

  async writeTextFile?(params: acp.WriteTextFileRequest): Promise<acp.WriteTextFileResponse> {
    // ACP file writes are executed locally by the CLI and may be invoked by the agent.
    this.ensureSessionMatch(params.sessionId as ACPSessionId);
    const resolvedPath = this.resolvePath(params.path);
    let oldText: string | null = null;
    try {
      oldText = await fs.readFile(resolvedPath, 'utf8');
    } catch (error) {
      if (!isNodeErrorCode(error, 'ENOENT')) {
        throw error;
      }
    }
    await fs.mkdir(path.dirname(resolvedPath), { recursive: true });
    await fs.writeFile(resolvedPath, params.content, 'utf8');
    if (this.options.onWriteTextFile) {
      try {
        await this.options.onWriteTextFile({
          path: resolvedPath,
          oldText,
          newText: params.content,
        });
      } catch (error) {
        this.logger.debug(
          `[${this.options.sessionId}] ACP write_text_file evidence callback failed: ${formatErrorMessage(error)}`
        );
      }
    }
    return {};
  }
  async readTextFile?(params: acp.ReadTextFileRequest): Promise<acp.ReadTextFileResponse> {
    // ACP file reads can return large payloads; they are streamed to the UI via notifications,
    this.ensureSessionMatch(params.sessionId as ACPSessionId);
    const resolvedPath = this.resolvePath(params.path);
    let content: string;
    try {
      content = await fs.readFile(resolvedPath, 'utf8');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        throw acp.RequestError.resourceNotFound(resolvedPath);
      }
      throw error;
    }
    const sliced = sliceTextByLines(content, params.line ?? null, params.limit ?? null);
    return { content: sliced };
  }
  async createTerminal?(params: acp.CreateTerminalRequest): Promise<acp.CreateTerminalResponse> {
    this.ensureSessionMatch(params.sessionId as ACPSessionId);
    const env =
      params.env?.reduce<Record<string, string>>((acc, variable) => {
        acc[variable.name] = variable.value;
        return acc;
      }, {}) ?? undefined;

    try {
      const terminalId = await this.terminalManager.createTerminal(
        params.sessionId,
        params.command,
        params.args ?? [],
        params.cwd ?? undefined,
        env,
        typeof params.outputByteLimit === 'bigint'
          ? params.outputByteLimit > BigInt(Number.MAX_SAFE_INTEGER)
            ? Number.MAX_SAFE_INTEGER
            : Number(params.outputByteLimit)
          : (params.outputByteLimit ?? undefined)
      );
      return { terminalId };
    } catch (error) {
      if (error instanceof TerminalSpawnError) {
        // An unusable command is a bad request, not a transport failure: answer
        // with a JSON-RPC code the agent can classify. A raw errno (`-2`) is
        // untyped on the wire and some agents abandon the ACP session over it.
        throw acp.RequestError.invalidParams({ details: error.message }, error.message);
      }
      throw error;
    }
  }
  async terminalOutput?(params: acp.TerminalOutputRequest): Promise<acp.TerminalOutputResponse> {
    this.ensureSessionMatch(params.sessionId as ACPSessionId);
    const result = await this.terminalManager.terminalOutput(params.sessionId, params.terminalId);
    return {
      output: result.output,
      truncated: result.truncated,
      exitStatus: result.exitStatus ?? undefined,
    };
  }
  async releaseTerminal?(
    params: acp.ReleaseTerminalRequest
  ): Promise<acp.ReleaseTerminalResponse | void> {
    this.ensureSessionMatch(params.sessionId as ACPSessionId);
    await this.terminalManager.releaseTerminal(params.sessionId, params.terminalId);
    return {};
  }
  async waitForTerminalExit?(
    params: acp.WaitForTerminalExitRequest
  ): Promise<acp.WaitForTerminalExitResponse> {
    this.ensureSessionMatch(params.sessionId as ACPSessionId);
    const exitStatus = await this.terminalManager.waitForTerminalExit(
      params.sessionId,
      params.terminalId
    );
    return exitStatus;
  }
  async killTerminal?(params: acp.KillTerminalRequest): Promise<acp.KillTerminalResponse | void> {
    this.ensureSessionMatch(params.sessionId as ACPSessionId);
    await this.terminalManager.killTerminal(params.sessionId, params.terminalId);
    return {};
  }

  getRateLimitsCapability() {
    return this.lodyExtensionCapabilities.rateLimits;
  }

  async getRateLimits(request: RateLimitsGetRequest = {}): Promise<RateLimitsSnapshot> {
    if (this.lodyExtensionCapabilities.rateLimits?.query !== true) {
      throw new Error('[ACP_RATE_LIMITS_UNSUPPORTED] Agent did not advertise rate-limit queries');
    }
    const connection = this.connection;
    if (!connection) {
      throw new Error('[ACP_RATE_LIMITS_UNAVAILABLE] ACP connection is not initialized');
    }
    return await queryRateLimitsViaWire(connection, request);
  }

  async cancelSubagent(taskId: string, reason?: string): Promise<void> {
    const sessionId = this.acpSessionId;
    const connection = this.connection;
    if (!sessionId || !connection) {
      throw new Error('[ACP_SUBAGENT_UNAVAILABLE] ACP session is not connected');
    }
    if (this.v2Connection && this.childSessionParents.has(taskId)) {
      await this.v2Connection.cancel({ sessionId: taskId });
      return;
    }
    if (this.lodyExtensionCapabilities.subagents?.cancel !== true) {
      throw new Error('[ACP_SUBAGENT_UNSUPPORTED] Agent did not advertise subagent management');
    }
    await connection.request(LODY_EXTENSION_METHODS.subagentsCancel, { sessionId, taskId, reason });
  }

  getGoalCapability(): LodyGoalCapability | undefined {
    return this.lodyExtensionCapabilities.goal;
  }

  resolveGoalActionTransport(action: SessionGoalAction): GoalActionTransport | null {
    return resolveGoalActionTransport(this.lodyExtensionCapabilities.goal, action);
  }

  /**
   * Move durable goal state without a turn.
   *
   * An active goal holds this session's single ACP prompt open across the
   * agent's own continuations, so a pause or clear that had to wait for a free
   * prompt slot would wait for the very thing it is trying to stop. The agent
   * publishes the resulting snapshot on its own session update; this response is
   * only the acknowledgement that the action landed.
   */
  async controlGoal(action: SessionGoalAction): Promise<void> {
    if (this.resolveGoalActionTransport(action) !== 'request') {
      throw new Error(
        `[ACP_GOAL_UNSUPPORTED] Agent did not advertise out-of-band goal control for ${action}`
      );
    }
    const sessionId = this.acpSessionId;
    const connection = this.connection;
    if (!sessionId || !connection) {
      throw new Error('[ACP_GOAL_UNAVAILABLE] ACP session is not connected');
    }
    const response = await connection.request<unknown, { sessionId: string; action: string }>(
      LODY_EXTENSION_METHODS.sessionGoal,
      { sessionId, action }
    );
    const parsed = z
      .object({ goal: LodyGoalSnapshotSchema.nullable().optional() })
      .safeParse(response);
    if (!parsed.success) {
      throw new Error(
        `[ACP_GOAL_INVALID_RESPONSE] Agent returned an invalid goal control response: ${parsed.error.message}`
      );
    }
    this.logger.debug(
      `[${this.options.sessionId}] Goal ${action} applied (status=${parsed.data.goal?.status ?? 'none'})`
    );
  }

  /**
   * Shape a prompt that carries a goal action.
   *
   * Metadata keeps the action off the transcript. A runtime that never
   * advertised the metadata transport would ignore it and run the fallback
   * blocks as an ordinary message, so those runtimes get the slash bridge that
   * they do understand.
   */
  private buildGoalControlPrompt(
    prompt: acp.ContentBlock[],
    control: GoalPromptControl
  ): { prompt: acp.ContentBlock[]; _meta?: acp.PromptRequest['_meta'] } {
    // This path already owns a prompt (including cold-session restoration).
    // Prefer the advertised prompt transport, not a live-session request.
    const transport = resolveGoalActionTransport(
      this.lodyExtensionCapabilities.goal,
      control.action,
      'prompt'
    );
    if (transport === 'promptMeta') {
      return { prompt, _meta: buildGoalPromptMeta(control) };
    }
    if (transport === 'slashCommand') {
      return { prompt: [{ type: 'text', text: buildGoalSlashCommandText(control) }] };
    }
    throw new Error(
      `[ACP_GOAL_UNSUPPORTED] Agent cannot run goal action ${control.action} inside a prompt`
    );
  }

  async extMethod(
    method: string,
    params: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    try {
      await this.handleExtensionMessage(method, params);
    } catch (error) {
      this.logger.warn(`Error handling extension method ${method}: ${error}`);
    }
    return {};
  }

  async extNotification?(method: string, params: Record<string, unknown>): Promise<void> {
    try {
      await this.handleExtensionMessage(method, params);
    } catch (error) {
      this.logger.warn(`Error handling extension notification ${method}: ${error}`);
    }
  }

  private markSubagentsDisconnected(): void {
    if (!this.acpSessionId) return;
    for (const [runId, previous] of this.subagentSnapshots) {
      if (previous.state !== 'pending' && previous.state !== 'running') continue;
      const snapshot: LodySubagentSnapshot = {
        ...previous,
        state: 'unknown',
        outputIncomplete: true,
        reason: { code: 'disconnected' },
      };
      this.subagentSnapshots.set(runId, snapshot);
      this.options.onUpdateMessage({
        sessionId: this.acpSessionId,
        update: {
          sessionUpdate: 'subagent_event',
          event: { version: 1, sessionId: this.acpSessionId, runId, type: 'snapshot', snapshot },
        },
      });
    }
  }

  private isKnownSubagentInteraction(meta: Record<string, unknown> | null | undefined): boolean {
    const lody = meta?.lody;
    if (!lody || typeof lody !== 'object' || !('subagentRunId' in lody)) return true;
    if (typeof lody.subagentRunId !== 'string') return false;
    const snapshot = this.subagentSnapshots.get(lody.subagentRunId);
    return (
      this.lodyExtensionCapabilities.subagentEvents?.version === 1 &&
      snapshot !== undefined &&
      (snapshot.state === 'pending' || snapshot.state === 'running')
    );
  }

  private async handleExtensionMessage(
    method: string,
    params: Record<string, unknown>
  ): Promise<void> {
    const logicalMethod = method.startsWith('_') ? method.slice(1) : method;
    if (logicalMethod === this.acknowledgedSteerCapability?.appliedNotificationMethod) {
      await this.handleSteerApplied(logicalMethod, params);
      return;
    }
    const event = parseLodyExtensionMessage({
      method,
      params,
      sessionId: this.acpSessionId ?? this.options.sessionId,
    });
    if (!event) {
      this.logger.debug(`[${this.options.sessionId}] Ignoring extension message ${logicalMethod}`);
      return;
    }
    switch (event.type) {
      case 'subagent': {
        if (this.lodyExtensionCapabilities.subagentEvents?.version !== 1 || !this.acpSessionId) {
          return;
        }
        const barrier = this.steerApplicationBarrier;
        if (barrier) await barrier;
        const childEvent = event.event;
        if (childEvent.sessionId !== this.acpSessionId) return;
        if (childEvent.type === 'snapshot') {
          const previous = this.subagentSnapshots.get(childEvent.runId);
          // Terminal executions cannot regain consent authority under the same ID.
          // A reactivated native thread must be assigned a fresh run by the adapter.
          if (
            previous &&
            ['completed', 'failed', 'cancelled'].includes(previous.state) &&
            childEvent.snapshot.state !== previous.state
          )
            return;
          this.subagentSnapshots.set(childEvent.runId, childEvent.snapshot);
        } else {
          const snapshot = this.subagentSnapshots.get(childEvent.runId);
          if (!snapshot || ['completed', 'failed', 'cancelled'].includes(snapshot.state)) return;
        }
        this.lastSessionUpdateAtMs = Date.now();
        this.options.onUpdateMessage({
          sessionId: childEvent.sessionId,
          update: { sessionUpdate: 'subagent_event', event: childEvent },
        });
        return;
      }
      case 'usage': {
        this.options.onUsageUpdate?.(
          normalizeLodySessionUsageUpdate(event.update),
          event.accountingId
        );
        return;
      }
      case 'promptSuggestion':
        if (
          this.lodyExtensionCapabilities.promptSuggestions?.version === 1 &&
          this.acpSessionId !== null &&
          event.update.sessionId === this.acpSessionId
        ) {
          this.options.onPromptSuggestion?.(event.update);
        }
        return;
      case 'sessionActivity':
        if (
          this.reportsSessionActivity() &&
          this.acpSessionId !== null &&
          event.update.sessionId === this.acpSessionId
        ) {
          const previous = this.getNativeWork();
          this.nativeActivity = event.update;
          const current = this.getNativeWork();
          if (previous !== current) this.options.onNativeWorkChanged?.(current);
          await this.sessionRuntime.ingestEvents([upliftV1SessionActivityUpdate(event.update)]);
        }
        return;
      case 'rateLimits':
        this.latestCapacityObservation = event.snapshot;
        if (event.snapshot.rateLimits.length) this.options.onRateLimitUpdate?.(event.snapshot);
        return;
    }
  }

  private async handleSteerApplied(method: string, params: Record<string, unknown>): Promise<void> {
    const parsed = parseSteerAppliedParams(params);
    if (!parsed) {
      this.logger.debug(
        `[${this.options.sessionId}] Dropping invalid steer application from ${method}`
      );
      return;
    }
    const acpSessionId = parsed.sessionId as ACPSessionId;
    if (!this.isCurrentAcpSession(acpSessionId)) {
      this.logger.debug(
        `[${this.options.sessionId}] Dropping steer application for mismatched ACP session: ${acpSessionId}`
      );
      return;
    }
    const waiter = this.steerApplicationWaiters.get(parsed.steerId);
    if (!waiter || waiter.sessionId !== acpSessionId) {
      this.logger.debug(
        `[${this.options.sessionId}] Dropping steer application without a matching waiter: ${parsed.steerId}`
      );
      return;
    }
    if (!waiter.applied) {
      waiter.applied = true;
      this.steerApplicationBarrier = waiter.released;
      waiter.resolve({ release: waiter.release });
    }
    await waiter.released;
    if (this.steerApplicationBarrier === waiter.released) {
      this.steerApplicationBarrier = null;
    }
    if (this.steerApplicationWaiters.get(parsed.steerId) === waiter) {
      this.steerApplicationWaiters.delete(parsed.steerId);
    }
  }

  /** The live process, rather than its provider identity, advertised title ownership. */
  supportsSessionTitleGeneration(): boolean {
    return this.lodyExtensionCapabilities.sessionTitle?.version === 1;
  }

  private handleAgentSessionTitleUpdate(notification: AcpSessionNotification): void {
    if (notification.update.sessionUpdate !== 'session_info_update') {
      return;
    }
    const title = resolveAuthoritativeSessionTitle({
      rawTitle: notification.update.title,
      meta: notification.update._meta as Record<string, unknown> | null | undefined,
      ownsSessionTitleCapability: this.supportsSessionTitleGeneration(),
      cliType: this.options.agentConfig?.cliType,
      agentType: this.options.agentConfig?.agentType,
    });
    if (title) {
      this.options.onSessionTitleUpdate?.(title);
    }
  }

  private isCodexAgent(): boolean {
    return this.options.agentConfig?.agentType === 'codex';
  }

  private getSessionStartMeta(forkSessionTurnId?: string) {
    const clientIdentifier = getV1GrokClientIdentifier(
      this.options.sessionId,
      this.options.agentConfig
    );
    const modelId = this.currentModel?.modelId ?? this.options.modelId;
    const encoded = encodeSessionSetupExtensionMeta({
      protocolVersion: 1,
      clientIdentifier,
      worktreeProject: this.worktreeProject,
      forkAtTurnId: forkSessionTurnId,
      modelId,
      configOptionValues: this.configOptionValues,
      includeSessionConfigInMeta: true,
    });
    const roots = this.additionalDirectories.length
      ? { additionalDirectories: this.additionalDirectories }
      : {};
    return {
      ...roots,
      ...(encoded._meta ? { _meta: encoded._meta } : {}),
    };
  }

  private isCurrentAcpSession(acpSessionId: string): boolean {
    return this.acpSessionId !== null && acpSessionId === this.acpSessionId;
  }

  private applySessionResponseState(sessionResponse: acp.NewSessionResponse): void {
    const initialCommands = readSessionAvailableCommands(sessionResponse);
    this.availableCommands = initialCommands ?? this.availableCommands;
    if (initialCommands !== undefined) {
      void this.sessionRuntime.ingestEvents([
        {
          kind: 'commands_updated',
          scope: rootSessionScope(sessionResponse.sessionId),
          commands: initialCommands.map(({ name, description, kind, inputHint }) => ({
            kind: kind === 'skill' ? ('skill' as const) : ('command' as const),
            name,
            description: description ?? '',
            ...(inputHint ? { inputHint } : {}),
          })),
        },
      ]);
    }
    this.currentModel = undefined;
    this.latestCapacityObservation = undefined;
    this.latestContextObservation = undefined;
    this.applyConfigOptionsState(
      sessionResponse.configOptions ?? [],
      sessionResponse.configOptions !== undefined
    );
    this.legacySessionModelState = readLegacySessionModelState(sessionResponse) ?? null;
    const initialModelOption = this.findConfigOptionByCategory('model');
    if (
      initialModelOption?.type === 'select' &&
      typeof initialModelOption.currentValue === 'string'
    ) {
      this.currentModel = this.resolveModelInfo(initialModelOption.currentValue);
    } else if (this.legacySessionModelState?.currentModelId) {
      this.currentModel = this.resolveModelInfo(this.legacySessionModelState.currentModelId);
    }
  }

  private applyConfigOptionsState(
    configOptions: readonly acp.SessionConfigOption[],
    replaceConfigOptionValues: boolean
  ): void {
    this.configOptions = filterAcpConfigOptions(configOptions);
    if (replaceConfigOptionValues) {
      for (const configId of Object.keys(this.configOptionValues)) {
        delete this.configOptionValues[configId];
      }
      for (const option of this.configOptions) {
        if (typeof option.currentValue === 'string' || typeof option.currentValue === 'boolean') {
          this.configOptionValues[option.id] = option.currentValue;
        }
      }
    }

    const modelOption = this.findConfigOptionByCategory('model');
    if (modelOption?.type === 'select' && typeof modelOption.currentValue === 'string') {
      this.currentModel = this.resolveModelInfo(modelOption.currentValue);
    } else if (this.currentModel) {
      this.currentModel = this.resolveModelInfo(this.currentModel.modelId);
    } else {
      this.currentModel = undefined;
    }
    for (const listener of this.configOptionsListeners) listener();
  }

  private retainLegacyConfigOptionValue(configId: string, value: AcpConfigOptionValue): void {
    this.configOptionValues[configId] = value;
    this.configOptions = this.configOptions.map((option) => {
      if (option.id !== configId) return option;
      if (option.type === 'select' && typeof value === 'string') {
        return { ...option, currentValue: value };
      }
      if (option.type === 'boolean' && typeof value === 'boolean') {
        return { ...option, currentValue: value };
      }
      return option;
    });
    for (const listener of this.configOptionsListeners) listener();
  }

  private resolveForkSessionMethod(
    connection: V1WireConnection
  ): V1WireConnection['forkSession'] | undefined {
    if (typeof connection.forkSession === 'function') {
      return connection.forkSession.bind(connection);
    }
    const legacy = (
      connection as { readonly unstable_forkSession?: V1WireConnection['forkSession'] }
    ).unstable_forkSession;
    return typeof legacy === 'function' ? legacy.bind(connection) : undefined;
  }

  async startSession(
    stream: acp.Stream,
    workdir: string,
    resumeSessionId?: ACPSessionId,
    timeoutOptions: AcpStartupTimeoutOptions = {},
    startupAbort?: Promise<never>,
    forkSessionId?: ACPSessionId,
    forkSessionTurnId?: string
  ): Promise<acp.NewSessionResponse> {
    this.availableCommands = undefined;
    this.antigravitySessionCwd = null;
    this.agentInfo = undefined;
    this.ports = null;
    this.negotiatedCapabilities = null;
    this.v1Connection = null;
    this.v2Connection = null;
    this.v2McpBridgeRegistration = null;
    this.v2ActivitySnapshot = null;
    this.seenV2ToolCallIds.clear();
    this.childSessionParents.clear();
    await this.sessionRuntime.resetSessionStartup();
    this.markSubagentsDisconnected();
    this.subagentSnapshots.clear();

    const grokClientIdentifier = getV1GrokClientIdentifier(
      this.options.sessionId,
      this.options.agentConfig
    );
    const devinClientCapabilitiesMeta = getV1DevinClientCapabilitiesMeta(this.options.agentConfig);
    this.worktreeProject = undefined;
    this.additionalDirectories = [];
    this.logger.debug(
      `[${this.options.sessionId}] Starting ACP client (workdir=${workdir} resumeSessionId=${
        resumeSessionId ?? 'none'
      } forkSessionId=${forkSessionId ?? 'none'})`
    );
    if (resumeSessionId && forkSessionId) {
      throw new Error(
        '[ACP_SESSION_START_INVALID] resumeSessionId and forkSessionId are exclusive'
      );
    }

    const startupAnalyticsProps = {
      ...(this.options.agentConfig?.cliType ? { cliType: this.options.agentConfig.cliType } : {}),
      ...(this.options.agentConfig?.agentType
        ? { agentType: this.options.agentConfig.agentType }
        : {}),
      ...(this.options.launcher ? { launcher: this.options.launcher } : {}),
      isResume: !!resumeSessionId,
      sessionId: this.options.sessionId,
      ...(this.options.workspaceId ? { workspaceId: this.options.workspaceId } : {}),
    };
    const startupStart = performance.now();

    const externalMcpLoad = this.options.loadExternalMcpServers?.();
    externalMcpLoad?.catch(() => undefined);

    const initStart = performance.now();
    this.options.onStartupStage?.({ type: 'initialize_start' });

    const ACP_INIT_TIMEOUT_MS = Math.max(
      0,
      timeoutOptions.initTimeoutMs ?? DEFAULT_ACP_INIT_TIMEOUT_MS
    );

    const v1InitRequest: acp.InitializeRequest = {
      protocolVersion: acp.PROTOCOL_VERSION,
      ...(grokClientIdentifier ? { _meta: { clientIdentifier: grokClientIdentifier } } : {}),
      clientCapabilities: {
        terminal: this.terminalEnabled,
        plan: {},
        auth: {
          terminal: true,
          ...(this.options.discoverAuthenticationMethods
            ? { _meta: { lody: { credentialForm: { version: 1 } } } }
            : {}),
        },
        session: {
          configOptions: {
            boolean: {},
          },
        },
        fs: {
          readTextFile: true,
          writeTextFile: true,
        },
        elicitation: {
          form: {},
          ...(this.options.discoverAuthenticationMethods ? { url: {} } : {}),
        },
        _meta: {
          ...devinClientCapabilitiesMeta,
          lody: {
            elicitation: { version: 1, answerNotes: true },
            subagentEvents: { version: 1 },
            promptSuggestions: { version: 1 },
          } satisfies LodyClientExtensionCapabilities,
        },
      },
    };

    const v2InitRequest: v2.InitializeRequest = {
      protocolVersion: 2,
      info: {
        name: 'lody',
        title: 'Lody',
        version: '2.0.0',
      },
      capabilities: {
        auth: {
          ...(this.terminalEnabled ? { terminal: {} } : {}),
          ...(this.options.discoverAuthenticationMethods
            ? {
                _meta: {
                  'ai.lody/credential_form': { version: 1 },
                  lody: { credentialForm: { version: 1 } },
                },
              }
            : {}),
        },
        elicitation: {
          form: {},
          ...(this.options.discoverAuthenticationMethods ? { url: {} } : {}),
        },
        session: {
          promptSuggestions: {},
          commands: {
            skill: {},
          },
        },
        _meta: {
          'ai.lody/elicitation': { version: 1, answerNotes: true },
          'ai.lody/prompt_suggestions': { version: 1 },
          lody: {
            elicitation: { version: 1, answerNotes: true },
            subagentEvents: { version: 1 },
            promptSuggestions: { version: 1 },
          } satisfies LodyClientExtensionCapabilities,
        },
      },
    };

    const cacheKey = this.options.agentConfig
      ? {
          agentIdentityKey: `${this.options.agentConfig.cliType}:${this.options.agentConfig.agentType}`,
          ...(this.options.agentVersionKey ? { versionKey: this.options.agentVersionKey } : {}),
        }
      : undefined;

    let handshake: Awaited<ReturnType<typeof negotiateWireDriverOnStream>>;
    try {
      handshake = await this.sessionRuntime.runBounded(
        () =>
          withAbort(
            negotiateWireDriverOnStream({
              target: stream,
              reconnectStream: this.options.reconnectStream,
              v2InitRequest,
              v1InitRequest,
              v2Callbacks: {
                sessionUpdate: (params) => this.v2SessionUpdate(params),
                requestPermission: (params, sig) => this.v2RequestPermission(params, sig),
                createElicitation: (params, sig) => this.v2CreateElicitation(params, sig),
                onExtensionRequest: (method, params) => this.extMethod(method, params),
                onExtensionNotification: (method, params) => this.extNotification!(method, params),
              },
              v1Callbacks: {
                sessionUpdate: (params) => this.sessionUpdate(params),
                requestPermission: (params) => this.requestPermission(params),
                createElicitation: (params) => this.unstable_createElicitation(params),
                readTextFile: (params) => this.readTextFile!(params),
                writeTextFile: (params) => this.writeTextFile!(params),
                createTerminal: (params) => this.createTerminal!(params),
                terminalOutput: (params) => this.terminalOutput!(params),
                releaseTerminal: (params) => this.releaseTerminal!(params),
                waitForTerminalExit: (params) => this.waitForTerminalExit!(params),
                killTerminal: (params) => this.killTerminal!(params),
                onExtensionRequest: (method, params) => this.extMethod(method, params),
                onExtensionNotification: (method, params) => this.extNotification!(method, params),
              },
              connectV1Driver: this.options.connectV1Driver ?? connectV1WireDriver,
              connectV2Driver: this.options.connectV2Driver ?? connectV2WireDriver,
              preferredProtocolVersion: this.options.preferredProtocolVersion,
              versionCache: this.options.versionCache,
              cacheKey,
            }),
            startupAbort
          ),
        'connection.initialize',
        ACP_INIT_TIMEOUT_MS
      );
    } catch (error) {
      const reason = classifyAcpProtocolReason(error);
      captureAcpProtocolInitFailed({ ...startupAnalyticsProps, reason });
      if (reason === 'timeout') {
        captureAcpStartupTimeout({ ...startupAnalyticsProps, timedOutOperation: 'initialize' });
      }
      throw error;
    }

    const activeConnection = handshake.connection;
    this.connection = activeConnection;
    activeConnection.signal?.addEventListener(
      'abort',
      () => {
        if (this.connection === activeConnection) {
          this.markSubagentsDisconnected();
          for (const waiter of [...this.v2TurnWaiters]) {
            waiter.reject(new Error('ACP V2 connection closed during active turn'));
          }
          this.v2TurnWaiters.clear();
        }
      },
      { once: true }
    );

    const initDurationMs = performance.now() - initStart;
    this.options.onStartupStage?.({ type: 'initialize_end', durationMs: initDurationMs });
    this.logger.debug(
      `[${this.options.sessionId}] ACP initialize finished in ${Math.round(initDurationMs)}ms (protocolVersion=${handshake.protocolVersion})`
    );

    if (handshake.protocolVersion === 2) {
      return await this.establishV2SessionAfterInit({
        v2Conn: handshake.connection,
        initResponse: handshake.initResponse,
        workdir,
        resumeSessionId,
        forkSessionId,
        forkSessionTurnId,
        timeoutOptions,
        startupAbort,
        externalMcpLoad,
        startupAnalyticsProps,
        startupStart,
        initDurationMs,
      });
    }

    const connection = handshake.connection;
    this.v1Connection = connection;
    const initResponse = handshake.initResponse;
    this.logger.debug(`[${this.options.sessionId}] ACP initialize response received`);
    this.agentInfo = initResponse.agentInfo ?? undefined;
    this.authMethods = [...(initResponse.authMethods ?? [])];
    this.agentMcpCapabilities = initResponse.agentCapabilities?.mcpCapabilities;

    const loadSessionCapability = initResponse.agentCapabilities?.loadSession;
    this.supportsLoadSession = !!loadSessionCapability;
    const hasLoadSessionMethod = typeof connection.loadSession === 'function';

    const resumeCapability = initResponse.agentCapabilities?.sessionCapabilities?.resume;
    this.supportsResume = !!resumeCapability;
    this.supportsHttpMcp = initResponse.agentCapabilities?.mcpCapabilities?.http === true;
    captureAcpProtocolInitCompleted({
      ...startupAnalyticsProps,
      initDurationMs,
      supportsResume: this.supportsResume || this.supportsLoadSession,
    });
    const hasResumeMethod = typeof connection.resumeSession === 'function';
    const closeCapability = initResponse.agentCapabilities?.sessionCapabilities?.close;
    this.supportsClose = !!closeCapability;
    this.supportsDelete = !!initResponse.agentCapabilities?.sessionCapabilities?.delete;
    const forkCapability = initResponse.agentCapabilities?.sessionCapabilities?.fork;
    this.supportsFork = !!forkCapability;
    const extensionMeta = initResponse.agentCapabilities?._meta as
      | Record<string, unknown>
      | null
      | undefined;
    this.lodyExtensionCapabilities = parseLodyExtensionCapabilities(extensionMeta);
    this.supportsForkAtTurn = this.lodyExtensionCapabilities.forkAtTurn?.version === 1;
    this.acknowledgedSteerCapability = parseAcknowledgedSteerCapability(extensionMeta);
    this.negotiatedCapabilities = upliftV1NegotiatedCapabilities({
      initResponse,
      lodyCapabilities: this.lodyExtensionCapabilities,
      hasAcknowledgedSteer: this.acknowledgedSteerCapability !== null,
    });
    this.ports = assembleV1SessionPorts({
      connection,
      capabilities: this.negotiatedCapabilities,
      lodyCapabilities: this.lodyExtensionCapabilities,
      clientIdentifier: grokClientIdentifier,
    });
    const hasCloseMethod = typeof connection.closeSession === 'function';
    const forkSessionFn = this.resolveForkSessionMethod(connection);
    const hasForkMethod = typeof forkSessionFn === 'function';
    this.logger.debug(
      `[${this.options.sessionId}] ACP capabilities (loadSession=${
        this.supportsLoadSession ? 'yes' : 'no'
      } loadSessionMethod=${hasLoadSessionMethod ? 'yes' : 'no'} resume=${
        this.supportsResume ? 'yes' : 'no'
      } resumeMethod=${hasResumeMethod ? 'yes' : 'no'} close=${
        this.supportsClose ? 'yes' : 'no'
      } closeMethod=${hasCloseMethod ? 'yes' : 'no'} delete=${
        this.supportsDelete ? 'yes' : 'no'
      } acknowledgedSteer=${
        this.acknowledgedSteerCapability ? 'yes' : 'no'
      } fork=${this.supportsFork ? 'yes' : 'no'} forkMethod=${hasForkMethod ? 'yes' : 'no'})`
    );

    if (
      this.lodyExtensionCapabilities.worktreeProject?.version === 1 &&
      this.options.resolveWorktreeProject
    ) {
      this.worktreeProject = await withAbort(this.options.resolveWorktreeProject(), startupAbort);
    }
    if (this.options.resolveAdditionalDirectories) {
      this.additionalDirectories = await withAbort(
        this.options.resolveAdditionalDirectories(
          initResponse.agentCapabilities?.sessionCapabilities?.additionalDirectories != null
        ),
        startupAbort
      );
    }
    const sessionStartMeta = this.getSessionStartMeta();

    this.logger.debug(`[${this.options.sessionId}] About to establish ACP session`);
    const newSessionStart = performance.now();
    this.options.onStartupStage?.({ type: 'new_session_start' });
    let sessionResponse: acp.NewSessionResponse;
    const { servers: mcpServers, mount: mcpMount } = await this.buildMcpServers(
      workdir,
      externalMcpLoad
    );
    if (mcpMount) this.options.onExternalMcpServersMounted?.(mcpMount);

    const canLoadSession = this.supportsLoadSession && hasLoadSessionMethod;
    const canResumeSession = this.supportsResume && hasResumeMethod;
    const canForkSession = this.supportsFork && hasForkMethod;

    const preferResumeOverLoad = prefersV1ResumeOverLoad(this.options.agentConfig);
    const shouldResume = Boolean(
      resumeSessionId && canResumeSession && (preferResumeOverLoad || !canLoadSession)
    );
    const shouldLoad = Boolean(resumeSessionId && canLoadSession && !shouldResume);
    const sessionPath: AcpSessionPath = forkSessionId
      ? 'fork'
      : shouldLoad
        ? 'load'
        : shouldResume
          ? 'resume'
          : 'new';

    if (forkSessionId && !canForkSession) {
      const reasons: string[] = [];
      if (!this.supportsFork) {
        reasons.push('agent_did_not_advertise_session_fork');
      }
      if (!hasForkMethod) {
        reasons.push('sdk_missing_forkSession');
      }
      const reason = reasons.join(', ');
      this.logger.error(
        `[${this.options.sessionId}] ACP fork unsupported (${reason}): ${forkSessionId}`
      );
      captureAcpSessionEstablishFailed({
        ...startupAnalyticsProps,
        sessionPath: 'fork',
        reason: 'protocol_error',
      });
      throw new Error(`[ACP_FORK_UNSUPPORTED] ${reason}`);
    }
    if (forkSessionId && forkSessionTurnId && !this.supportsForkAtTurn) {
      throw new Error('[ACP_FORK_AT_TURN_UNSUPPORTED] agent_did_not_advertise_lody_forkAtTurn');
    }

    if (resumeSessionId) {
      if (!canLoadSession && !canResumeSession) {
        const reasons: string[] = [];
        if (!this.supportsLoadSession && !this.supportsResume) {
          reasons.push('agent_did_not_advertise_resume_or_loadSession');
        }
        if (!hasLoadSessionMethod && !hasResumeMethod) {
          reasons.push('sdk_missing_loadSession_and_resumeSession');
        }
        const reason = reasons.join(', ');
        this.logger.error(
          `[${this.options.sessionId}] ACP resume unsupported (${reason}): ${resumeSessionId}`
        );
        captureAcpSessionEstablishFailed({
          ...startupAnalyticsProps,
          sessionPath: 'resume',
          reason: 'protocol_error',
        });
        throw new Error(`[ACP_RESUME_UNSUPPORTED] ${reason}`);
      }
    }

    // agy compares edit targets by realpath against the raw cwd, so a symlinked workdir
    // (macOS /tmp, /var/folders) makes in-workspace edits look out of bounds.
    const acpSessionCwd = this.isAntigravityServer()
      ? await fs.realpath(workdir).catch(() => workdir)
      : workdir;
    this.antigravitySessionCwd = acpSessionCwd;

    if (forkSessionId) {
      const forkStart = performance.now();
      try {
        const ACP_FORK_SESSION_TIMEOUT_MS = Math.max(
          0,
          timeoutOptions.newSessionTimeoutMs ?? 120_000
        );
        sessionResponse = await this.sessionRuntime.runBounded(
          () =>
            withAbort(
              forkSessionFn!({
                sessionId: forkSessionId as unknown as acp.SessionId,
                cwd: acpSessionCwd,
                mcpServers,
                ...this.getSessionStartMeta(forkSessionTurnId),
              }),
              startupAbort
            ),
          'connection.forkSession',
          ACP_FORK_SESSION_TIMEOUT_MS
        );
        this.logger.debug(
          `[${this.options.sessionId}] ACP fork succeeded in ${Math.round(
            performance.now() - forkStart
          )}ms (sourceAcpSessionId=${forkSessionId}, acpSessionId=${sessionResponse.sessionId})`
        );
      } catch (error) {
        if (isAcpAuthenticationRequired(error)) {
          this.authenticationRequired = true;
          throw new AcpAuthenticationRequiredError(this.authMethods, { cause: error });
        }
        const reason = classifyAcpProtocolReason(error);
        captureAcpSessionEstablishFailed({
          ...startupAnalyticsProps,
          sessionPath: 'fork',
          reason,
        });
        if (reason === 'timeout') {
          captureAcpStartupTimeout({
            ...startupAnalyticsProps,
            timedOutOperation: 'fork_session',
          });
        }
        throw new Error(`[ACP_FORK_FAILED] ${formatErrorMessage(error)}`, { cause: error });
      }
    } else if (resumeSessionId && shouldLoad) {
      const loadStart = performance.now();
      try {
        this.logger.debug(
          `[${this.options.sessionId}] Attempting ACP loadSession (acpSessionId=${resumeSessionId})`
        );
        const ACP_LOAD_SESSION_TIMEOUT_MS = Math.max(
          0,
          timeoutOptions.loadSessionTimeoutMs ?? timeoutOptions.newSessionTimeoutMs ?? 120_000
        );
        const loadResponse = await this.sessionRuntime.runBounded(
          () =>
            withAbort(
              connection.loadSession({
                sessionId: resumeSessionId,
                cwd: acpSessionCwd,
                mcpServers,
                ...sessionStartMeta,
              }),
              startupAbort
            ),
          'connection.loadSession',
          ACP_LOAD_SESSION_TIMEOUT_MS
        );
        const loadDurationMs = performance.now() - loadStart;
        sessionResponse = {
          ...(loadResponse ?? {}),
          sessionId: resumeSessionId as unknown as acp.SessionId,
        };
        this.logger.debug(
          `[${this.options.sessionId}] ACP loadSession succeeded in ${Math.round(
            loadDurationMs
          )}ms (acpSessionId=${resumeSessionId})`
        );
      } catch (error) {
        if (isAcpAuthenticationRequired(error)) {
          this.authenticationRequired = true;
          throw new AcpAuthenticationRequiredError(this.authMethods, { cause: error });
        }
        const loadDurationMs = performance.now() - loadStart;
        this.logger.debug(
          `[${this.options.sessionId}] ACP loadSession failed in ${Math.round(
            loadDurationMs
          )}ms (acpSessionId=${resumeSessionId}): ${formatErrorMessage(error)}`
        );
        const reason = classifyAcpProtocolReason(error);
        captureAcpSessionEstablishFailed({ ...startupAnalyticsProps, sessionPath: 'load', reason });
        if (reason === 'timeout') {
          captureAcpStartupTimeout({
            ...startupAnalyticsProps,
            timedOutOperation: 'load_session',
          });
        }
        throw new Error(`[ACP_RESUME_FAILED] loadSession: ${formatErrorMessage(error)}`, {
          cause: error,
        });
      }
    } else if (resumeSessionId && shouldResume) {
      const resumeStart = performance.now();
      try {
        this.logger.debug(
          `[${this.options.sessionId}] Attempting ACP resume (acpSessionId=${resumeSessionId})`
        );
        const ACP_RESUME_SESSION_TIMEOUT_MS = Math.max(
          0,
          timeoutOptions.resumeSessionTimeoutMs ?? timeoutOptions.newSessionTimeoutMs ?? 120_000
        );
        const resumeResponse = await this.sessionRuntime.runBounded(
          () =>
            withAbort(
              connection.resumeSession({
                sessionId: resumeSessionId,
                cwd: acpSessionCwd,
                mcpServers,
                ...sessionStartMeta,
              }),
              startupAbort
            ),
          'connection.resumeSession',
          ACP_RESUME_SESSION_TIMEOUT_MS
        );
        const resumeDurationMs = performance.now() - resumeStart;
        sessionResponse = {
          ...(resumeResponse ?? {}),
          sessionId: resumeSessionId as unknown as acp.SessionId,
        };
        this.logger.debug(
          `[${this.options.sessionId}] ACP resume succeeded in ${Math.round(
            resumeDurationMs
          )}ms (acpSessionId=${resumeSessionId})`
        );
      } catch (error) {
        if (isAcpAuthenticationRequired(error)) {
          this.authenticationRequired = true;
          throw new AcpAuthenticationRequiredError(this.authMethods, { cause: error });
        }
        const resumeDurationMs = performance.now() - resumeStart;
        this.logger.debug(
          `[${this.options.sessionId}] ACP resume failed in ${Math.round(
            resumeDurationMs
          )}ms (acpSessionId=${resumeSessionId}): ${formatErrorMessage(error)}`
        );
        const reason = classifyAcpProtocolReason(error);
        captureAcpSessionEstablishFailed({
          ...startupAnalyticsProps,
          sessionPath: 'resume',
          reason,
        });
        if (reason === 'timeout') {
          captureAcpStartupTimeout({
            ...startupAnalyticsProps,
            timedOutOperation: 'resume_session',
          });
        }
        throw new Error(`[ACP_RESUME_FAILED] ${formatErrorMessage(error)}`, { cause: error });
      }
    } else {
      this.logger.debug(
        `[${this.options.sessionId}] Calling connection.newSession (cwd=${workdir})`
      );
      const ACP_NEW_SESSION_TIMEOUT_MS = Math.max(
        0,
        timeoutOptions.newSessionTimeoutMs ?? DEFAULT_ACP_NEW_SESSION_TIMEOUT_MS
      );

      try {
        sessionResponse = await this.sessionRuntime.runBounded(
          () =>
            withAbort(
              connection.newSession({ cwd: acpSessionCwd, mcpServers, ...sessionStartMeta }),
              startupAbort
            ),
          'connection.newSession',
          ACP_NEW_SESSION_TIMEOUT_MS
        );
      } catch (error) {
        if (isAcpAuthenticationRequired(error)) {
          this.authenticationRequired = true;
          throw new AcpAuthenticationRequiredError(this.authMethods, { cause: error });
        }
        const reason = classifyAcpProtocolReason(error);
        captureAcpSessionEstablishFailed({ ...startupAnalyticsProps, sessionPath: 'new', reason });
        if (reason === 'timeout') {
          captureAcpStartupTimeout({
            ...startupAnalyticsProps,
            timedOutOperation: 'new_session',
          });
        }
        throw error;
      }
      this.logger.debug(`[${this.options.sessionId}] connection.newSession returned`);
    }
    this.authenticationRequired = false;
    const newSessionDurationMs = performance.now() - newSessionStart;
    this.options.onStartupStage?.({ type: 'new_session_end', durationMs: newSessionDurationMs });
    this.logger.debug(
      `[${this.options.sessionId}] ACP session start finished in ${Math.round(
        newSessionDurationMs
      )}ms (acpSessionId=${sessionResponse.sessionId} resumed=${
        resumeSessionId && sessionResponse.sessionId === resumeSessionId ? 'yes' : 'no'
      })`
    );
    this.logger.debug(`ACP Session started: ${summarizeNewSessionResponse(sessionResponse)}`);
    this.logger.trace('ACP Session started (full response):', sessionResponse);
    await this.sessionRuntime.setActiveWireSession(sessionResponse.sessionId, workdir);
    this.applySessionResponseState(sessionResponse);

    const availableModesCount = sessionResponse.modes?.availableModes?.length ?? 0;
    captureAcpSessionEstablished({
      ...startupAnalyticsProps,
      sessionPath,
      availableModesCount,
      establishDurationMs: newSessionDurationMs,
    });
    captureAcpStartupCompleted({
      ...startupAnalyticsProps,
      sessionPath,
      totalStartupMs: performance.now() - startupStart,
      initDurationMs,
      sessionEstablishDurationMs: newSessionDurationMs,
    });

    this.acpSessionId = sessionResponse.sessionId;
    this.devinSubagentTaskIds.clear();
    this.logger.debug(
      `[${this.options.sessionId}] ACP session id set: ${sessionResponse.sessionId}`
    );
    this.sessionWorkdir = workdir;
    this.logger.debug(`ACP Session mode set to agent: ${sessionResponse.sessionId}`);
    return sessionResponse;
  }

  private async resolveV2ForkCursorId(
    sourceSessionId: string,
    forkSessionTurnId: string | undefined
  ): Promise<string | undefined> {
    if (!forkSessionTurnId) return undefined;
    const store = await this.sessionRuntime.getEntityStore();
    const direct = store.cursorsById.get(forkSessionTurnId);
    if (direct && direct.sessionId === sourceSessionId) return direct.cursorId;
    for (const targetType of ['message', 'turn', 'tool_call'] as const) {
      const matched = store.cursorIdByTargetKey.get(
        `${sourceSessionId}:${targetType}:${forkSessionTurnId}`
      );
      if (matched) return matched;
    }
    for (const rec of store.cursorsById.values()) {
      if (rec.sessionId === sourceSessionId && rec.targetId === forkSessionTurnId) {
        return rec.cursorId;
      }
    }
    return undefined;
  }

  private async establishV2SessionAfterInit(args: {
    readonly v2Conn: V2WireConnection;
    readonly initResponse: v2.InitializeResponse;
    readonly workdir: string;
    readonly resumeSessionId?: ACPSessionId;
    readonly forkSessionId?: ACPSessionId;
    readonly forkSessionTurnId?: string;
    readonly timeoutOptions: AcpStartupTimeoutOptions;
    readonly startupAbort?: Promise<never>;
    readonly externalMcpLoad?: Promise<SessionMcpCatalogSelector>;
    readonly startupAnalyticsProps: {
      cliType?: AgentConfigCliType;
      agentType?: string;
      launcher?: AcpLauncher;
      isResume: boolean;
      sessionId: SessionId;
      workspaceId?: WorkspaceId;
    };
    readonly startupStart: number;
    readonly initDurationMs: number;
  }): Promise<acp.NewSessionResponse> {
    const { v2Conn, initResponse, workdir, resumeSessionId, forkSessionId, forkSessionTurnId } =
      args;
    this.v2Connection = v2Conn;
    this.agentInfo = initResponse.info;
    this.authMethods = (initResponse.authMethods ?? []).map((m) => {
      const mapped = mapV2AuthMethod(m);
      return {
        id: mapped.id,
        name: mapped.name,
        ...(mapped.description != null ? { description: mapped.description } : {}),
        ...(mapped.meta ? { _meta: mapped.meta } : {}),
      };
    }) as acp.AuthMethod[];

    const sessionCaps = initResponse.capabilities?.session;
    this.supportsLoadSession = false;
    this.supportsResume = sessionCaps != null;
    this.supportsHttpMcp = sessionCaps?.mcp?.http != null;
    this.supportsClose = sessionCaps != null;
    this.supportsDelete = sessionCaps?.delete != null;
    this.supportsFork = sessionCaps?.fork != null;
    this.agentMcpCapabilities = {
      http: this.supportsHttpMcp,
      sse: false,
    };

    captureAcpProtocolInitCompleted({
      ...args.startupAnalyticsProps,
      initDurationMs: args.initDurationMs,
      supportsResume: this.supportsResume,
    });

    const extensionMeta = initResponse.capabilities?._meta as
      | Record<string, unknown>
      | null
      | undefined;
    this.lodyExtensionCapabilities = parseLodyExtensionCapabilities(extensionMeta);
    this.supportsForkAtTurn =
      this.supportsFork || this.lodyExtensionCapabilities.forkAtTurn?.version === 1;
    /** ACP v2 natively supports mid-turn `session/prompt` steer with `idempotencyKey` (P1). */
    this.acknowledgedSteerCapability = {
      transport: 'prompt',
      appliedNotificationMethod: '',
      upstreamTurn: 'same',
      configPolicy: 'apply',
    };

    const capabilities = mapV2NegotiatedCapabilities({
      initResponse,
      lodyCapabilities: this.lodyExtensionCapabilities,
    });
    this.negotiatedCapabilities = capabilities;
    this.ports = assembleV2SessionPorts({
      connection: v2Conn,
      capabilities,
      lodyCapabilities: this.lodyExtensionCapabilities,
      supportsSystemPrompt: sessionCaps?.systemPrompt != null,
    });

    if (
      this.lodyExtensionCapabilities.worktreeProject?.version === 1 &&
      this.options.resolveWorktreeProject
    ) {
      this.worktreeProject = await withAbort(
        this.options.resolveWorktreeProject(),
        args.startupAbort
      );
    }
    if (this.options.resolveAdditionalDirectories) {
      this.additionalDirectories = await withAbort(
        this.options.resolveAdditionalDirectories(sessionCaps?.additionalDirectories != null),
        args.startupAbort
      );
    }

    const newSessionStart = performance.now();
    this.options.onStartupStage?.({ type: 'new_session_start' });

    const acpSessionCwd = this.isAntigravityServer()
      ? await fs.realpath(workdir).catch(() => workdir)
      : workdir;
    this.antigravitySessionCwd = acpSessionCwd;

    if (
      this.options.probeOptionsOnly &&
      !resumeSessionId &&
      !forkSessionId &&
      capabilities.session.optionsProbe
    ) {
      const ACP_OPTIONS_PROBE_TIMEOUT_MS = Math.max(
        0,
        args.timeoutOptions.newSessionTimeoutMs ?? DEFAULT_ACP_NEW_SESSION_TIMEOUT_MS
      );
      let optionsRes: v2.SessionOptionsResponse;
      try {
        optionsRes = await this.sessionRuntime.runBounded(
          () =>
            withAbort(
              v2Conn.getSessionOptions({
                cwd: acpSessionCwd,
              }),
              args.startupAbort
            ),
          'connection.getSessionOptions',
          ACP_OPTIONS_PROBE_TIMEOUT_MS
        );
      } catch (error) {
        if (isAcpAuthenticationRequired(error)) {
          this.authenticationRequired = true;
          throw new AcpAuthenticationRequiredError(this.authMethods, { cause: error });
        }
        const reason = classifyAcpProtocolReason(error);
        captureAcpSessionEstablishFailed({
          ...args.startupAnalyticsProps,
          sessionPath: 'new',
          reason,
        });
        if (reason === 'timeout') {
          captureAcpStartupTimeout({
            ...args.startupAnalyticsProps,
            timedOutOperation: 'new_session',
          });
        }
        throw error;
      }

      this.authenticationRequired = false;
      const probeDurationMs = performance.now() - newSessionStart;
      this.options.onStartupStage?.({ type: 'new_session_end', durationMs: probeDurationMs });

      const probeCommands = this.mapV2AvailableCommandsSummary(optionsRes.availableCommands ?? []);
      this.availableCommands = probeCommands;
      const probeScope = rootSessionScope('__options_probe__');
      const probeEvents = [
        ...(optionsRes.configOptions !== undefined
          ? [
              {
                kind: 'config_options_updated' as const,
                scope: probeScope,
                configOptions: mapV2ConfigOptions(optionsRes.configOptions),
              },
            ]
          : []),
        {
          kind: 'commands_updated' as const,
          scope: probeScope,
          commands: mapV2AvailableCommands(optionsRes.availableCommands ?? []),
        },
      ];
      await this.sessionRuntime.ingestEvents(probeEvents);

      const probeSynthesized: acp.NewSessionResponse = {
        sessionId: '' as acp.SessionId,
        ...(optionsRes.configOptions !== undefined
          ? {
              configOptions: toLegacyConfigOptions(
                optionsRes.configOptions
              ) as unknown as acp.SessionConfigOption[],
            }
          : {}),
        ...(optionsRes.availableCommands !== undefined
          ? ({ availableCommands: probeCommands } as Record<string, unknown>)
          : {}),
        ...(optionsRes._meta ? { _meta: optionsRes._meta } : {}),
      };
      this.applySessionResponseState(probeSynthesized);
      this.acpSessionId = null;
      this.sessionWorkdir = workdir;
      return probeSynthesized;
    }

    const resolveEndpoint = this.options.mcpHttpEndpointOverride ?? getLodyMcpHttpEndpoint;
    if (
      capabilities.mcpTransports.acpChannel &&
      this.options.workspaceId &&
      this.options.machineId &&
      resolveEndpoint() !== null
    ) {
      const workspaceId = this.options.workspaceId;
      const machineId = this.options.machineId;
      this.v2McpBridgeRegistration = registerOutOfProcessLodyMcpOverAcp(v2Conn, {
        name: 'lody',
        resolveEndpoint,
        resolveSessionContext: () => ({
          sessionId: this.options.sessionId,
          workspaceId,
          machineId,
          workdir: this.sessionWorkdir ?? workdir,
        }),
        isAcceptedAcpSession: (sid) => this.isAcceptedV2SessionId(sid),
      });
    }

    const { servers: rawMcpServers, mount: mcpMount } = await this.buildMcpServers(
      workdir,
      args.externalMcpLoad
    );
    if (mcpMount) this.options.onExternalMcpServersMounted?.(mcpMount);
    const v2McpServers = encodeMcpServersForV2(
      this.convertAcpMcpServersToDomain(rawMcpServers),
      capabilities
    );

    if (forkSessionId && !this.supportsFork) {
      captureAcpSessionEstablishFailed({
        ...args.startupAnalyticsProps,
        sessionPath: 'fork',
        reason: 'protocol_error',
      });
      throw new Error('[ACP_FORK_UNSUPPORTED] agent_did_not_advertise_session_fork');
    }
    if (resumeSessionId && !this.supportsResume) {
      captureAcpSessionEstablishFailed({
        ...args.startupAnalyticsProps,
        sessionPath: 'resume',
        reason: 'protocol_error',
      });
      throw new Error('[ACP_RESUME_UNSUPPORTED] agent_did_not_advertise_resume');
    }

    const initialModelId = this.currentModel?.modelId ?? this.options.modelId;
    const initialValues: Record<string, string | boolean> = {
      ...this.configOptionValues,
      ...(initialModelId && this.configOptionValues.model === undefined
        ? { model: initialModelId }
        : {}),
    };
    const initialConfigOptions = encodeInitialConfigOptionsForV2(
      initialValues,
      capabilities.session.optionsProbe
    );

    const sessionPath: AcpSessionPath = forkSessionId ? 'fork' : resumeSessionId ? 'resume' : 'new';

    let establishedId: string;
    let rawV2ConfigOptions: readonly v2.SessionConfigOption[] | undefined;
    let rawV2Commands: readonly v2.AvailableCommand[] | undefined;
    let rawResponseMeta: Record<string, unknown> | null | undefined;

    if (forkSessionId) {
      const cursorId = await this.resolveV2ForkCursorId(forkSessionId, forkSessionTurnId);
      const extMeta = encodeSessionSetupExtensionMeta({
        protocolVersion: 2,
        worktreeProject: this.worktreeProject,
        forkAtTurnId: !cursorId ? forkSessionTurnId : undefined,
        modelId: initialModelId,
        configOptionValues: this.configOptionValues,
        includeSessionConfigInMeta: !capabilities.session.optionsProbe,
      });
      const ACP_FORK_TIMEOUT_MS = Math.max(0, args.timeoutOptions.newSessionTimeoutMs ?? 120_000);
      try {
        const res = await this.sessionRuntime.runBounded(
          () =>
            withAbort(
              v2Conn.forkSession({
                sessionId: forkSessionId,
                cwd: acpSessionCwd,
                mcpServers: v2McpServers,
                ...(cursorId ? { cursorId } : {}),
                ...(initialConfigOptions ? { configOptions: initialConfigOptions } : {}),
                ...(extMeta._meta ? { _meta: extMeta._meta } : {}),
              }),
              args.startupAbort
            ),
          'connection.forkSession',
          ACP_FORK_TIMEOUT_MS
        );
        establishedId = res.sessionId;
        rawV2ConfigOptions = res.configOptions ?? undefined;
        rawV2Commands = res.availableCommands ?? undefined;
        rawResponseMeta = res._meta;
      } catch (error) {
        if (isAcpAuthenticationRequired(error)) {
          this.authenticationRequired = true;
          throw new AcpAuthenticationRequiredError(this.authMethods, { cause: error });
        }
        const reason = classifyAcpProtocolReason(error);
        captureAcpSessionEstablishFailed({
          ...args.startupAnalyticsProps,
          sessionPath: 'fork',
          reason,
        });
        if (reason === 'timeout') {
          captureAcpStartupTimeout({
            ...args.startupAnalyticsProps,
            timedOutOperation: 'fork_session',
          });
        }
        throw new Error(`[ACP_FORK_FAILED] ${formatErrorMessage(error)}`, { cause: error });
      }
    } else if (resumeSessionId) {
      const extMeta = encodeSessionSetupExtensionMeta({
        protocolVersion: 2,
        worktreeProject: this.worktreeProject,
        modelId: initialModelId,
        configOptionValues: this.configOptionValues,
        includeSessionConfigInMeta: !capabilities.session.optionsProbe,
      });
      const ACP_RESUME_TIMEOUT_MS = Math.max(
        0,
        args.timeoutOptions.resumeSessionTimeoutMs ??
          args.timeoutOptions.newSessionTimeoutMs ??
          120_000
      );
      try {
        const res = await this.sessionRuntime.runBounded(
          () =>
            withAbort(
              v2Conn.resumeSession({
                sessionId: resumeSessionId,
                cwd: acpSessionCwd,
                mcpServers: v2McpServers,
                ...(this.additionalDirectories.length > 0
                  ? { additionalDirectories: this.additionalDirectories }
                  : {}),
                ...(initialConfigOptions ? { configOptions: initialConfigOptions } : {}),
                ...(extMeta._meta ? { _meta: extMeta._meta } : {}),
              }),
              args.startupAbort
            ),
          'connection.resumeSession',
          ACP_RESUME_TIMEOUT_MS
        );
        establishedId = resumeSessionId;
        rawV2ConfigOptions = res.configOptions ?? undefined;
        rawV2Commands = res.availableCommands ?? undefined;
        rawResponseMeta = res._meta;
      } catch (error) {
        if (isAcpAuthenticationRequired(error)) {
          this.authenticationRequired = true;
          throw new AcpAuthenticationRequiredError(this.authMethods, { cause: error });
        }
        const reason = classifyAcpProtocolReason(error);
        captureAcpSessionEstablishFailed({
          ...args.startupAnalyticsProps,
          sessionPath: 'resume',
          reason,
        });
        if (reason === 'timeout') {
          captureAcpStartupTimeout({
            ...args.startupAnalyticsProps,
            timedOutOperation: 'resume_session',
          });
        }
        throw new Error(`[ACP_RESUME_FAILED] ${formatErrorMessage(error)}`, { cause: error });
      }
    } else {
      const extMeta = encodeSessionSetupExtensionMeta({
        protocolVersion: 2,
        worktreeProject: this.worktreeProject,
        modelId: initialModelId,
        configOptionValues: this.configOptionValues,
        includeSessionConfigInMeta: !capabilities.session.optionsProbe,
      });
      const ACP_NEW_SESSION_TIMEOUT_MS = Math.max(
        0,
        args.timeoutOptions.newSessionTimeoutMs ?? DEFAULT_ACP_NEW_SESSION_TIMEOUT_MS
      );
      try {
        const res = await this.sessionRuntime.runBounded(
          () =>
            withAbort(
              v2Conn.newSession({
                cwd: acpSessionCwd,
                mcpServers: v2McpServers,
                ...(this.additionalDirectories.length > 0
                  ? { additionalDirectories: this.additionalDirectories }
                  : {}),
                ...(initialConfigOptions ? { configOptions: initialConfigOptions } : {}),
                ...(extMeta._meta ? { _meta: extMeta._meta } : {}),
              }),
              args.startupAbort
            ),
          'connection.newSession',
          ACP_NEW_SESSION_TIMEOUT_MS
        );
        establishedId = res.sessionId;
        rawV2ConfigOptions = res.configOptions ?? undefined;
        rawV2Commands = res.availableCommands ?? undefined;
        rawResponseMeta = res._meta;
      } catch (error) {
        if (isAcpAuthenticationRequired(error)) {
          this.authenticationRequired = true;
          throw new AcpAuthenticationRequiredError(this.authMethods, { cause: error });
        }
        const reason = classifyAcpProtocolReason(error);
        captureAcpSessionEstablishFailed({
          ...args.startupAnalyticsProps,
          sessionPath: 'new',
          reason,
        });
        if (reason === 'timeout') {
          captureAcpStartupTimeout({
            ...args.startupAnalyticsProps,
            timedOutOperation: 'new_session',
          });
        }
        throw error;
      }
    }

    this.authenticationRequired = false;
    const newSessionDurationMs = performance.now() - newSessionStart;
    this.options.onStartupStage?.({ type: 'new_session_end', durationMs: newSessionDurationMs });

    const mappedInitialCommands =
      rawV2Commands !== undefined ? this.mapV2AvailableCommandsSummary(rawV2Commands) : undefined;
    if (mappedInitialCommands !== undefined) {
      this.availableCommands = mappedInitialCommands;
    }
    const synthesizedResponse: acp.NewSessionResponse = {
      sessionId: establishedId as acp.SessionId,
      ...(rawV2ConfigOptions !== undefined
        ? {
            configOptions: toLegacyConfigOptions(
              rawV2ConfigOptions
            ) as unknown as acp.SessionConfigOption[],
          }
        : {}),
      ...(mappedInitialCommands !== undefined
        ? ({ availableCommands: mappedInitialCommands } as Record<string, unknown>)
        : {}),
      ...(rawResponseMeta ? { _meta: rawResponseMeta } : {}),
    };

    await this.sessionRuntime.setActiveWireSession(establishedId, workdir);
    const startupEvents = [
      ...(rawV2ConfigOptions !== undefined
        ? [
            {
              kind: 'config_options_updated' as const,
              scope: rootSessionScope(establishedId),
              configOptions: mapV2ConfigOptions(rawV2ConfigOptions),
            },
          ]
        : []),
      ...(rawV2Commands !== undefined
        ? [
            {
              kind: 'commands_updated' as const,
              scope: rootSessionScope(establishedId),
              commands: mapV2AvailableCommands(rawV2Commands),
            },
          ]
        : []),
    ];
    if (startupEvents.length > 0) {
      await this.sessionRuntime.ingestEvents(startupEvents);
    }
    this.applySessionResponseState(synthesizedResponse);

    captureAcpSessionEstablished({
      ...args.startupAnalyticsProps,
      sessionPath,
      availableModesCount: 0,
      establishDurationMs: newSessionDurationMs,
    });
    captureAcpStartupCompleted({
      ...args.startupAnalyticsProps,
      sessionPath,
      totalStartupMs: performance.now() - args.startupStart,
      initDurationMs: args.initDurationMs,
      sessionEstablishDurationMs: newSessionDurationMs,
    });

    this.acpSessionId = establishedId;
    this.sessionWorkdir = workdir;
    return synthesizedResponse;
  }

  /**
   * Establish the provider session used by edit-and-resend without changing the
   * currently active ACP session. The caller can therefore fail before cancel
   * and leave the old turn untouched.
   */
  async prepareReplacementSession(
    forkSessionTurnId?: string,
    timeoutMs: number = 120_000
  ): Promise<acp.NewSessionResponse> {
    const connection = this.connection;
    const workdir = this.sessionWorkdir;
    const sourceSessionId = this.acpSessionId;
    if (!connection || !workdir || !sourceSessionId) {
      throw new Error('[ACP_SESSION_UNAVAILABLE] Current ACP session is not ready');
    }

    const acpSessionCwd = this.antigravitySessionCwd ?? workdir;
    const { servers: mcpServers, mount } = await this.buildMcpServers(
      workdir,
      this.options.loadExternalMcpServers?.()
    );
    const prepared = (response: acp.NewSessionResponse) => {
      if (mount) this.preparedMcpMounts.set(response, mount);
      return response;
    };
    if (this.v2Connection && this.negotiatedCapabilities) {
      const v2Conn = this.v2Connection;
      const caps = this.negotiatedCapabilities;
      const v2McpServers = encodeMcpServersForV2(
        this.convertAcpMcpServersToDomain(mcpServers),
        caps
      );
      const initialConfigOptions = encodeInitialConfigOptionsForV2(
        this.configOptionValues,
        caps.session.optionsProbe
      );
      if (!forkSessionTurnId) {
        try {
          const extMeta = encodeSessionSetupExtensionMeta({
            protocolVersion: 2,
            worktreeProject: this.worktreeProject,
            modelId: this.currentModel?.modelId ?? this.options.modelId,
            configOptionValues: this.configOptionValues,
            includeSessionConfigInMeta: !caps.session.optionsProbe,
          });
          const res = await this.sessionRuntime.runBounded(
            () =>
              v2Conn.newSession({
                cwd: acpSessionCwd,
                mcpServers: v2McpServers,
                ...(this.additionalDirectories.length > 0
                  ? { additionalDirectories: this.additionalDirectories }
                  : {}),
                ...(initialConfigOptions ? { configOptions: initialConfigOptions } : {}),
                ...(extMeta._meta ? { _meta: extMeta._meta } : {}),
              }),
            'connection.newSession.editAndResend',
            timeoutMs
          );
          return prepared({
            sessionId: res.sessionId as acp.SessionId,
            ...(res.configOptions !== undefined && res.configOptions !== null
              ? {
                  configOptions: toLegacyConfigOptions(
                    res.configOptions
                  ) as unknown as acp.SessionConfigOption[],
                }
              : {}),
            ...(res._meta ? { _meta: res._meta } : {}),
          });
        } catch (error) {
          throw new Error(`[ACP_SESSION_PREPARE_FAILED] ${formatErrorMessage(error)}`, {
            cause: error,
          });
        }
      }

      if (!this.supportsFork) {
        throw new Error('[ACP_FORK_AT_TURN_UNSUPPORTED] Provider cannot fork at this turn');
      }
      const cursorId = await this.resolveV2ForkCursorId(sourceSessionId, forkSessionTurnId);
      if (!cursorId && !this.lodyExtensionCapabilities.forkAtTurn) {
        throw new Error('[ACP_FORK_AT_TURN_UNSUPPORTED] Provider cannot fork at this turn');
      }
      try {
        const extMeta = encodeSessionSetupExtensionMeta({
          protocolVersion: 2,
          worktreeProject: this.worktreeProject,
          forkAtTurnId: !cursorId ? forkSessionTurnId : undefined,
          modelId: this.currentModel?.modelId ?? this.options.modelId,
          configOptionValues: this.configOptionValues,
          includeSessionConfigInMeta: !caps.session.optionsProbe,
        });
        const res = await this.sessionRuntime.runBounded(
          () =>
            v2Conn.forkSession({
              sessionId: sourceSessionId,
              cwd: acpSessionCwd,
              mcpServers: v2McpServers,
              ...(cursorId ? { cursorId } : {}),
              ...(initialConfigOptions ? { configOptions: initialConfigOptions } : {}),
              ...(extMeta._meta ? { _meta: extMeta._meta } : {}),
            }),
          'connection.forkSession.editAndResend',
          timeoutMs
        );
        return prepared({
          sessionId: res.sessionId as acp.SessionId,
          ...(res.configOptions !== undefined && res.configOptions !== null
            ? {
                configOptions: toLegacyConfigOptions(
                  res.configOptions
                ) as unknown as acp.SessionConfigOption[],
              }
            : {}),
          ...(res._meta ? { _meta: res._meta } : {}),
        });
      } catch (error) {
        throw new Error(`[ACP_FORK_FAILED] ${formatErrorMessage(error)}`, { cause: error });
      }
    }

    const v1Conn = this.v1Connection ?? (connection as V1WireConnection);
    if (!forkSessionTurnId) {
      try {
        return prepared(
          await this.sessionRuntime.runBounded(
            () =>
              v1Conn.newSession({
                cwd: acpSessionCwd,
                mcpServers,
                ...this.getSessionStartMeta(),
              }),
            'connection.newSession.editAndResend',
            timeoutMs
          )
        );
      } catch (error) {
        throw new Error(`[ACP_SESSION_PREPARE_FAILED] ${formatErrorMessage(error)}`, {
          cause: error,
        });
      }
    }

    const forkSessionFn = this.resolveForkSessionMethod(v1Conn);
    if (!this.supportsFork || !this.supportsForkAtTurn || typeof forkSessionFn !== 'function') {
      throw new Error('[ACP_FORK_AT_TURN_UNSUPPORTED] Provider cannot fork at this turn');
    }

    try {
      return prepared(
        await this.sessionRuntime.runBounded(
          () =>
            forkSessionFn({
              sessionId: sourceSessionId as unknown as acp.SessionId,
              cwd: acpSessionCwd,
              mcpServers,
              ...this.getSessionStartMeta(forkSessionTurnId),
            }),
          'connection.forkSession.editAndResend',
          timeoutMs
        )
      );
    } catch (error) {
      throw new Error(`[ACP_FORK_FAILED] ${formatErrorMessage(error)}`, { cause: error });
    }
  }

  adoptPreparedSession(sessionResponse: acp.NewSessionResponse): void {
    const previousWork = this.getNativeWork();
    this.availableCommands = undefined;
    void this.sessionRuntime.setActiveWireSession(sessionResponse.sessionId, this.sessionWorkdir);
    this.applySessionResponseState(sessionResponse);
    this.acpSessionId = sessionResponse.sessionId;
    const mount = this.preparedMcpMounts.get(sessionResponse);
    if (mount) this.options.onExternalMcpServersMounted?.(mount);
    const currentWork = this.getNativeWork();
    if (previousWork !== currentWork) this.options.onNativeWorkChanged?.(currentWork);
    this.devinSubagentTaskIds.clear();
    this.authenticationRequired = false;
    this.logger.debug(
      `[${this.options.sessionId}] Adopted replacement ACP session: ${sessionResponse.sessionId}`
    );
  }

  supportsSessionFork(): boolean {
    return this.supportsFork;
  }

  supportsActiveTurnFork(): boolean {
    return this.supportsFork && this.supportsForkAtTurn;
  }

  steerPrompt(
    sessionId: ACPSessionId,
    prompt: acp.ContentBlock[],
    options?: { signal?: AbortSignal }
  ): SteerPromptRun {
    if (this.v2Connection && this.ports) {
      return this.steerPromptV2(sessionId, prompt, options);
    }
    const capability = this.acknowledgedSteerCapability;
    if (!capability) {
      throw new Error('Agent does not support acknowledged steer');
    }
    const steerId = randomUUID();
    let resolveApplication!: (lease: SteerApplicationLease) => void;
    let rejectApplication!: (error: unknown) => void;
    const applied = new Promise<SteerApplicationLease>((resolve, reject) => {
      resolveApplication = resolve;
      rejectApplication = reject;
    });
    let resolveRelease!: () => void;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      resolveRelease();
    };
    const waiter: SteerApplicationWaiter = {
      sessionId,
      applied: false,
      resolve: resolveApplication,
      reject: rejectApplication,
      released: new Promise<void>((resolve) => {
        resolveRelease = resolve;
      }),
      release,
    };
    this.steerApplicationWaiters.set(steerId, waiter);

    let completion: Promise<acp.PromptResponse | undefined>;
    let submission: Promise<unknown>;
    if (capability.requestMethod) {
      const activePrompt = this.activePromptCompletion;
      if (!activePrompt || activePrompt.sessionId !== sessionId) {
        this.steerApplicationWaiters.delete(steerId);
        waiter.release();
        throw new Error('No active ACP prompt completion is available for steer handoff');
      }
      completion = activePrompt.promise;
      submission = this.requestSteeringExtension(
        capability.requestMethod,
        sessionId,
        prompt,
        steerId,
        options?.signal
      );
    } else {
      completion = this.prompt(sessionId, prompt, {
        signal: options?.signal,
        _meta: buildSteerRequestMeta(capability, steerId),
      });
      submission = completion;
    }
    const failUnapplied = (error: unknown) => {
      if (!waiter.applied && this.steerApplicationWaiters.get(steerId) === waiter) {
        this.steerApplicationWaiters.delete(steerId);
        waiter.reject(error);
        waiter.release();
      }
    };
    if (submission !== completion) {
      // A refusal ends the steer immediately; the turn it was aimed at may run on.
      void submission.catch(failUnapplied);
    }
    // Otherwise wait for BOTH. The upstream turn's own response can beat the
    // agent's answer to the steer request onto the wire (the Codex adapter drains
    // session notifications before it refuses), and that answer is the verdict
    // that says whether the prompt was taken — losing it to the turn's response
    // would downgrade a provable refusal to an ambiguous failure and strand the
    // user's message. Both settle: the turn completes, and the request is either
    // answered or rejected when the connection closes.
    void Promise.allSettled([submission, completion]).then(([submitted]) => {
      failUnapplied(
        submitted.status === 'rejected'
          ? submitted.reason
          : new Error(`Steer ${steerId} completed before application`)
      );
    });
    const outcome: Promise<SteerOutcomeResult> = applied.then(
      (application) => ({ outcome: 'applied', application }),
      (error: unknown) => ({
        outcome: error instanceof AgentSteerNotDeliveredError ? 'not-applied' : 'unknown',
        error,
      })
    );
    return { completion, outcome };
  }

  private async requestSteeringExtension(
    method: string,
    sessionId: ACPSessionId,
    prompt: acp.ContentBlock[],
    steerId: string,
    signal?: AbortSignal
  ): Promise<void> {
    let request: Promise<unknown>;
    try {
      this.ensureSessionMatch(sessionId);
      const connection = this.connection;
      if (!connection) {
        throw new Error('ACP connection is not available');
      }
      if (signal?.aborted) {
        throw new Error('Agent steer aborted');
      }
      request = connection.request<
        unknown,
        {
          sessionId: string;
          prompt: acp.ContentBlock[];
          steerId: string;
        }
      >(method, { sessionId, prompt, steerId });
      this.trackPendingExecution(request);
    } catch (error) {
      // Nothing was written to the agent, so the prompt is provably still ours.
      throw new AgentSteerNotDeliveredError(
        `Could not submit acknowledged steer ${steerId}: ${formatErrorMessage(error)}`,
        error
      );
    }
    let abortListener: (() => void) | undefined;
    const abort = signal
      ? new Promise<never>((_, reject) => {
          abortListener = () => reject(new Error('Agent steer aborted'));
          signal.addEventListener('abort', abortListener, { once: true });
        })
      : undefined;
    try {
      const response = await withAbort(request, abort).catch((error: unknown) => {
        // Only the agent's own `invalid request` answer proves it declined the
        // prompt (Codex answers `No active Codex turn to steer`). A closed
        // connection, a dead agent process, or an internal error may have left
        // the prompt inside the live turn, so those stay ambiguous — re-sending
        // one of those would deliver the user's message twice.
        throw isAcpInvalidRequestError(error)
          ? new AgentSteerNotDeliveredError(
              `Agent refused the acknowledged steer request ${method}: ${formatErrorMessage(error)}`,
              error
            )
          : error;
      });
      const parsed = z.object({ outcome: z.enum(['injected', 'failed']) }).safeParse(response);
      if (!parsed.success) {
        throw new Error(`Agent returned an invalid acknowledged steer response for ${method}`);
      }
      if (parsed.data.outcome === 'failed') {
        throw new AgentSteerNotDeliveredError(
          `Agent reported that acknowledged steer ${steerId} was not applied`
        );
      }
    } finally {
      if (signal && abortListener) {
        signal.removeEventListener('abort', abortListener);
      }
    }
  }

  /**
   * What the agent does that no Lody turn accounts for, from the Core
   * `sessionActivity` level: `running` while it works by itself or waits on a
   * permission request, else `background` while background tasks it will be
   * woken by are live. Null when it is idle, reported nothing for the current
   * ACP session, or does not advertise the capability.
   */
  private steerPromptV2(
    sessionId: ACPSessionId,
    prompt: acp.ContentBlock[],
    options?: { signal?: AbortSignal }
  ): SteerPromptRun {
    const steerId = randomUUID();
    const activePrompt = this.activePromptCompletion;
    if (!activePrompt || activePrompt.sessionId !== sessionId) {
      const err = new AgentSteerNotDeliveredError(
        `No active ACP V2 turn to steer for session ${sessionId}`
      );
      return {
        completion: Promise.resolve(undefined),
        outcome: Promise.resolve({ outcome: 'not-applied', error: err }),
      };
    }

    if (options?.signal?.aborted) {
      const err = new AgentSteerNotDeliveredError('Agent steer aborted before submission');
      return {
        completion: activePrompt.promise,
        outcome: Promise.resolve({ outcome: 'not-applied', error: err }),
      };
    }

    const ports = this.ports!;
    const domainBlocks = this.expandLeadingSlashSkillBlocks(prompt.map(upliftV1ContentBlock));

    let resolveRelease!: () => void;
    let released = false;
    const releasedPromise = new Promise<void>((resolve) => {
      resolveRelease = resolve;
    });
    const release = () => {
      if (released) return;
      released = true;
      resolveRelease();
    };

    const submitPromise = ports.prompt.submit({
      sessionId,
      content: domainBlocks,
      idempotencyKey: steerId,
      deliveryIntent: 'steer',
    });
    this.trackPendingExecution(submitPromise);

    const outcome: Promise<SteerOutcomeResult> = submitPromise.then(
      async (verdict): Promise<SteerOutcomeResult> => {
        if (verdict.status === 'inserted') {
          if (verdict.messageId) {
            await this.sessionRuntime.acknowledgePromptEcho(
              rootSessionScope(sessionId),
              verdict.messageId
            );
          }
          this.steerApplicationBarrier = releasedPromise;
          void releasedPromise.then(() => {
            if (this.steerApplicationBarrier === releasedPromise) {
              this.steerApplicationBarrier = null;
            }
          });
          return {
            outcome: 'applied',
            application: { release },
          };
        }
        release();
        if (verdict.status === 'rejected_before_insert') {
          return {
            outcome: 'not-applied',
            error: new AgentSteerNotDeliveredError(verdict.reason),
          };
        }
        return {
          outcome: 'unknown',
          error: verdict.cause ?? new Error(verdict.message),
        };
      },
      (error: unknown): SteerOutcomeResult => {
        release();
        return {
          outcome: 'unknown',
          error,
        };
      }
    );

    return {
      completion: activePrompt.promise,
      outcome,
    };
  }

  /** Core `sessionActivity` v1 and ACP v2 `state_update` use replace semantics. */
  reportsSessionActivity(): boolean {
    return (
      this.v2Connection !== null || this.lodyExtensionCapabilities.sessionActivity?.version === 1
    );
  }

  private isAntigravityServer(): boolean {
    return shouldResolveRealpathSessionCwd({
      agentConfig: this.options.agentConfig,
      agentInfo: this.agentInfo,
    });
  }

  getNativeWork(): NativeAgentWork {
    if (this.v2Connection !== null) {
      const snap = this.v2ActivitySnapshot;
      if (!snap || this.acpSessionId === null) return null;
      if (snap.state === 'running' || snap.state === 'requires_action') return 'running';
      return snap.background.length > 0 ? 'background' : null;
    }
    const activity = this.nativeActivity;
    if (!activity || activity.sessionId !== this.acpSessionId) return null;
    if (activity.state !== 'idle') return 'running';
    return activity.backgroundTaskCount > 0 ? 'background' : null;
  }

  /** True while authoritative native work is active. */
  hasUnsettledNativeWork(): boolean {
    return this.getNativeWork() !== null;
  }

  /** Raw prompts and steer submissions remain owned after their local waits end. */
  get pendingPromptCompletion(): Promise<void> | null {
    return this.pendingPrompts.size > 0
      ? Promise.allSettled([...this.pendingPrompts]).then(() => undefined)
      : null;
  }

  private trackPendingExecution(request: Promise<unknown>): void {
    if (this.options.workspaceId) daemonLossObserver.trackRaw(this.options.workspaceId, request);
    this.pendingPrompts.add(request);
    const release = () => {
      this.pendingPrompts.delete(request);
    };
    void request.then(release, release);
  }

  async prompt(
    sessionId: ACPSessionId,
    prompt: acp.ContentBlock[],
    options?: {
      signal?: AbortSignal;
      _meta?: acp.PromptRequest['_meta'];
      /**
       * Run a goal action inside this prompt. The action travels as metadata so
       * the conversation never carries command text; runtimes that predate that
       * capability get the `/goal …` bridge instead.
       */
      goalControl?: GoalPromptControl;
    }
  ) {
    if (this.v2Connection) {
      return await this.promptV2(sessionId, prompt, options);
    }
    const goalPrompt = options?.goalControl
      ? this.buildGoalControlPrompt(prompt, options.goalControl)
      : null;
    if (goalPrompt) {
      prompt = goalPrompt.prompt;
    }
    const span = startTraceSpan(this.logger, 'agent_client.prompt', {
      sessionId: this.options.sessionId,
      acpSessionId: sessionId,
      promptBlocks: prompt.length,
      ...(options?.goalControl ? { goalAction: options.goalControl.action } : {}),
    });
    this.logger.debug(
      `[${this.options.sessionId}] AgentClient.prompt called (acpSessionId=${sessionId})`
    );
    try {
      this.ensureSessionMatch(sessionId);
      const abortSignal = options?.signal;
      if (abortSignal?.aborted) {
        throw new Error('Agent prompt aborted');
      }
      this.logger.debug(
        `[${this.options.sessionId}] Session match verified, calling connection.prompt`
      );
      const promptMeta = goalPrompt?._meta ?? options?._meta;
      const antigravityModel = this.isAntigravityServer() ? this.currentModel?.modelId : undefined;
      const usageAccountingId = antigravityModel ? `${sessionId}:scope:${randomUUID()}` : undefined;
      const promptPromise = this.resolveV1Connection()?.prompt({
        sessionId,
        prompt,
        ...(promptMeta ? { _meta: promptMeta } : {}),
      });
      if (!promptPromise) {
        this.logger.error(
          `[${this.options.sessionId}] connection.prompt returned undefined - connection may be closed`
        );
        span.end({ outcome: 'undefined-promise' });
        return undefined;
      }

      // A local abort does not finish the remote request. Track every raw
      // request, including overlapping prompts used by acknowledged handoff.
      this.trackPendingExecution(promptPromise);
      if (antigravityModel) {
        void promptPromise
          .then((result: acp.PromptResponse) => {
            const usage = readAntigravityPromptUsage(
              result,
              sessionId,
              antigravityModel,
              this.latestContextObservation?.size
            );
            if (usage) this.options.onUsageUpdate?.(usage, usageAccountingId);
          })
          .catch(() => {
            this.logger.debug(
              `[${this.options.sessionId}] Antigravity optional token usage unavailable`
            );
          });
      }

      let abortListener: (() => void) | undefined;
      let trackedPromptCompletion: ActivePromptCompletion | undefined;

      try {
        const abortPromise = abortSignal
          ? new Promise<never>((_, reject) => {
              abortListener = () => {
                this.logger.debug(
                  `[${this.options.sessionId}] AgentClient.prompt aborted; sending ACP cancel (acpSessionId=${sessionId})`
                );
                void this.cancel(sessionId).catch((error: unknown) => {
                  this.logger.debug(
                    `[${this.options.sessionId}] Failed to cancel aborted prompt: ${formatErrorMessage(error)}`
                  );
                });
                reject(new Error('Agent prompt aborted'));
              };
              abortSignal.addEventListener('abort', abortListener, { once: true });
            })
          : null;
        const completion = abortPromise
          ? Promise.race([promptPromise, abortPromise])
          : promptPromise;
        trackedPromptCompletion = { sessionId, promise: completion };
        this.activePromptCompletion = trackedPromptCompletion;
        const result = await completion;
        span.end({ outcome: 'returned' });
        this.logger.debug(`[${this.options.sessionId}] connection.prompt returned`);
        return result;
      } catch (error) {
        this.logger.error(
          `[${this.options.sessionId}] connection.prompt failed (${this.describePromptDiagnosticContext()}): ${formatErrorMessage(
            error,
            { includeStack: true }
          )}`
        );
        throw error;
      } finally {
        if (this.activePromptCompletion === trackedPromptCompletion) {
          this.activePromptCompletion = null;
        }
        if (abortSignal && abortListener) {
          abortSignal.removeEventListener('abort', abortListener);
        }
      }
    } catch (error) {
      span.fail(error);
      throw error;
    } finally {
      this.codexRetryTracker.completeActive();
    }
  }

  private async promptV2(
    sessionId: ACPSessionId,
    prompt: acp.ContentBlock[],
    options?: {
      signal?: AbortSignal;
      _meta?: acp.PromptRequest['_meta'];
      goalControl?: GoalPromptControl;
    }
  ): Promise<acp.PromptResponse | undefined> {
    const goalPrompt = options?.goalControl
      ? this.buildGoalControlPrompt(prompt, options.goalControl)
      : null;
    const effectiveBlocks = goalPrompt ? goalPrompt.prompt : prompt;
    const span = startTraceSpan(this.logger, 'agent_client.prompt_v2', {
      sessionId: this.options.sessionId,
      acpSessionId: sessionId,
      promptBlocks: effectiveBlocks.length,
      ...(options?.goalControl ? { goalAction: options.goalControl.action } : {}),
    });

    try {
      this.ensureSessionMatch(sessionId);
      const v2Conn = this.v2Connection;
      if (!v2Conn) {
        span.end({ outcome: 'undefined-promise' });
        return undefined;
      }
      const abortSignal = options?.signal;
      if (abortSignal?.aborted) {
        throw new Error('Agent prompt aborted');
      }

      const allowSkills = Boolean(this.negotiatedCapabilities?.promptContent.skillBlock);
      const allowInlineSkills = Boolean(
        this.negotiatedCapabilities?.promptContent.inlineSkillBlock
      );
      const domainBlocks = this.expandLeadingSlashSkillBlocks(
        effectiveBlocks.map(upliftV1ContentBlock)
      );
      const v2Blocks = domainBlocks.flatMap((domainBlock, index) =>
        encodeDomainContentBlockToV2(domainBlock, allowSkills && (index === 0 || allowInlineSkills))
      );
      const nonEmptyV2Blocks: v2.ContentBlock[] =
        v2Blocks.length > 0 ? v2Blocks : [{ type: 'text', text: ' ' }];

      const promptMeta = goalPrompt?._meta ?? options?._meta;
      const idempotencyKey = randomUUID();

      let resolveTurn!: (snapshot: SessionActivitySnapshot) => void;
      let rejectTurn!: (error: unknown) => void;
      const turnWaiterPromise = new Promise<SessionActivitySnapshot>((resolve, reject) => {
        resolveTurn = resolve;
        rejectTurn = reject;
      });
      const waiter: V2TurnCompletionWaiter = {
        sessionId,
        settledSnapshot: null,
        resolve: resolveTurn,
        reject: rejectTurn,
      };
      this.v2TurnWaiters.add(waiter);

      let abortListener: (() => void) | undefined;
      let trackedPromptCompletion: ActivePromptCompletion | undefined;

      const runTurn = async (): Promise<acp.PromptResponse> => {
        const submitPromise = v2Conn.prompt({
          sessionId,
          prompt: nonEmptyV2Blocks,
          idempotencyKey,
          ...(promptMeta ? { _meta: promptMeta } : {}),
        });
        this.trackPendingExecution(submitPromise);

        const submitted = await submitPromise;
        await this.sessionRuntime.acknowledgePromptEcho(
          rootSessionScope(sessionId),
          submitted.messageId
        );

        const idleSnapshot = waiter.settledSnapshot ?? (await turnWaiterPromise);
        if (idleSnapshot.stopReason === 'error') {
          const errMessage = idleSnapshot.error?.message ?? 'ACP V2 turn ended with error';
          const err = Object.assign(new Error(errMessage), {
            ...(idleSnapshot.error?.code !== undefined ? { code: idleSnapshot.error.code } : {}),
            ...(idleSnapshot.error?.data !== undefined ? { data: idleSnapshot.error.data } : {}),
          });
          throw err;
        }
        const stopReason = (idleSnapshot.stopReason ?? 'end_turn') as acp.StopReason;
        return { stopReason };
      };

      const rawTurnPromise = runTurn();
      this.trackPendingExecution(rawTurnPromise);

      try {
        const abortPromise = abortSignal
          ? new Promise<never>((_, reject) => {
              abortListener = () => {
                void this.cancel(sessionId).catch(() => {});
                reject(new Error('Agent prompt aborted'));
              };
              abortSignal.addEventListener('abort', abortListener, { once: true });
            })
          : null;
        const completion = abortPromise
          ? Promise.race([rawTurnPromise, abortPromise])
          : rawTurnPromise;
        trackedPromptCompletion = { sessionId, promise: completion };
        this.activePromptCompletion = trackedPromptCompletion;
        const result = await completion;
        span.end({ outcome: 'returned' });
        return result;
      } finally {
        this.v2TurnWaiters.delete(waiter);
        if (this.activePromptCompletion === trackedPromptCompletion) {
          this.activePromptCompletion = null;
        }
        if (abortSignal && abortListener) {
          abortSignal.removeEventListener('abort', abortListener);
        }
      }
    } catch (error) {
      span.fail(error);
      throw error;
    }
  }

  async cancel(sessionId: ACPSessionId) {
    this.ensureSessionMatch(sessionId);
    return await this.connection?.cancel({ sessionId });
  }

  async closeSession(sessionId: ACPSessionId, timeoutMs: number = 5000): Promise<boolean> {
    this.ensureSessionMatch(sessionId);

    return await this.closeDetachedSession(sessionId, timeoutMs);
  }

  async closeDetachedSession(sessionId: ACPSessionId, timeoutMs: number = 5000): Promise<boolean> {
    if (!this.supportsClose) {
      this.logger.debug(
        `[${this.options.sessionId}] Skipping ACP session close: agent did not advertise session.close`
      );
      return false;
    }

    const closeSession = this.connection?.closeSession;
    if (typeof closeSession !== 'function') {
      this.logger.debug(
        `[${this.options.sessionId}] Skipping ACP session close: SDK connection has no closeSession`
      );
      return false;
    }

    this.logger.debug(
      `[${this.options.sessionId}] Closing ACP session (acpSessionId=${sessionId} timeoutMs=${timeoutMs})`
    );
    await this.sessionRuntime.runBounded(
      () => closeSession.call(this.connection, { sessionId }),
      'connection.closeSession',
      timeoutMs,
      Math.min(timeoutMs, 1000)
    );
    this.logger.debug(
      `[${this.options.sessionId}] ACP session close finished (acpSessionId=${sessionId})`
    );
    return true;
  }
  /**
   * Removes a session Lody will never resume (title generation) from the agent's
   * `session/list` history. Per ACP, `session/delete` closes an active session
   * first. Returns false without a request when the agent does not advertise it.
   */
  async deleteSession(sessionId: ACPSessionId, timeoutMs: number = 5000): Promise<boolean> {
    this.ensureSessionMatch(sessionId);
    const connection = this.connection;
    if (!this.supportsDelete || !connection) {
      this.logger.debug(
        `[${this.options.sessionId}] Skipping ACP session delete: agent did not advertise session.delete`
      );
      return false;
    }
    this.logger.debug(
      `[${this.options.sessionId}] Deleting ACP session (acpSessionId=${sessionId} timeoutMs=${timeoutMs})`
    );
    await this.sessionRuntime.runBounded(
      () => connection.deleteSession({ sessionId }),
      'connection.deleteSession',
      timeoutMs,
      Math.min(timeoutMs, 1000)
    );
    return true;
  }

  /**
   * Set a session configuration option via the new configOptions API.
   * Returns the updated configOptions array, or undefined on failure.
   */
  async setSessionConfigOption(
    sessionId: ACPSessionId,
    configId: string,
    value: AcpConfigOptionValue
  ): Promise<acp.SessionConfigOption[] | undefined> {
    this.logger.debug(
      `[${this.options.sessionId}] setSessionConfigOption called (configId=${configId} value=${value})`
    );
    this.ensureSessionMatch(sessionId);

    if (this.v2Connection) {
      const v2Conn = this.v2Connection;
      const v2Req: v2.SetSessionConfigOptionRequest =
        typeof value === 'boolean'
          ? { sessionId, configId, type: 'boolean', value }
          : { sessionId, configId, type: 'id', value };
      const v2Result = await this.sessionRuntime.runTransportRetry(async () => {
        const promise = v2Conn.setSessionConfigOption(v2Req);
        return await withSlowOperationWarning(
          promise,
          this.logger,
          'connection.setSessionConfigOption',
          this.options.sessionId
        );
      }, 'setSessionConfigOption');
      if (v2Result?.configOptions !== undefined) {
        await this.sessionRuntime.ingestEvents([
          {
            kind: 'config_options_updated',
            scope: rootSessionScope(sessionId),
            configOptions: mapV2ConfigOptions(v2Result.configOptions),
          },
        ]);
        const legacyOptions = toLegacyConfigOptions(
          v2Result.configOptions
        ) as unknown as acp.SessionConfigOption[];
        this.applyConfigOptionsState(legacyOptions, true);
        return legacyOptions;
      }
      if (v2Result) {
        this.retainLegacyConfigOptionValue(configId, value);
        return this.configOptions;
      }
      return undefined;
    }

    const request =
      typeof value === 'boolean'
        ? { sessionId, configId, type: 'boolean' as const, value }
        : { sessionId, configId, value };

    const result = await this.sessionRuntime.runTransportRetry(async () => {
      const promise = this.resolveV1Connection()?.setSessionConfigOption(request);
      if (promise) {
        return await withSlowOperationWarning(
          promise,
          this.logger,
          'connection.setSessionConfigOption',
          this.options.sessionId
        );
      }
      return undefined;
    }, 'setSessionConfigOption');

    if (result?.configOptions !== undefined) {
      this.applyConfigOptionsState(result.configOptions, true);
    } else if (result) {
      this.retainLegacyConfigOptionValue(configId, value);
    }

    this.logger.debug(
      `[${this.options.sessionId}] ACP session config option set: ${configId}=${value}`
    );
    return result?.configOptions;
  }

  getAvailableCommands(): AcpCommandSummary[] | undefined {
    return this.availableCommands;
  }

  /** Commands observed for `acpSessionId`; undefined once this client serves another session. */
  getAvailableCommandsForSession(acpSessionId: string): AcpCommandSummary[] | undefined {
    return this.isCurrentAcpSession(acpSessionId) ? this.availableCommands : undefined;
  }

  /**
   * Standard ACP agents advertise commands with `available_commands_update` after
   * `session/new` returns. Resolves with the observed list as soon as one exists, or with
   * `undefined` once `timeoutMs` elapses or `signal` aborts; never rejects.
   */
  waitForAvailableCommands(
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<AcpCommandSummary[] | undefined> {
    if (this.availableCommands !== undefined || signal?.aborted) {
      return Promise.resolve(this.availableCommands);
    }
    return this.sessionRuntime
      .waitForAvailableCommands(timeoutMs, signal)
      .then((cmds) => cmds ?? this.availableCommands);
  }

  /** Returns the config options currently known for this session. */
  getConfigOptions(): acp.SessionConfigOption[] {
    return this.configOptions;
  }

  subscribeConfigOptions(listener: () => void): () => void {
    this.configOptionsListeners.add(listener);
    return () => {
      this.configOptionsListeners.delete(listener);
    };
  }

  getAutomaticToolPermissionOutcome(
    request: acp.RequestPermissionRequest,
    pending: boolean
  ): acp.RequestPermissionResponse['outcome'] | undefined {
    if (request.sessionId !== this.acpSessionId) return undefined;
    return getBuiltinToolPermissionOutcome({
      agentConfig: this.options.agentConfig,
      configOptions: this.configOptions,
      request,
      pending,
    });
  }

  /**
   * Find the configOption with the given category, if available.
   */
  private findConfigOptionByCategory(category: string): acp.SessionConfigOption | undefined {
    return this.configOptions.find((opt) => opt.category === category);
  }

  /**
   * Resolve a model id to its full `ModelInfo` (with the agent's human-readable
   * `name`) and attach the active thinking level. Uses the "model" config
   * option's label, falling back to the raw id when the agent reported no name.
   */
  private resolveModelInfo(modelId: string): ModelInfo {
    const base: ModelInfo = {
      modelId,
      name:
        this.findModelConfigOptionName(modelId) ??
        this.legacySessionModelState?.availableModels.find((model) => model.modelId === modelId)
          ?.name ??
        modelId,
    };
    return this.attachThoughtLevel(base);
  }

  /**
   * Stash the active thinking/reasoning level label under `ModelInfo._meta` so
   * the chat UI can render it after the model name. No-op (and does not copy the
   * object) when the agent exposes no thought-level option.
   */
  private attachThoughtLevel(model: ModelInfo): ModelInfo {
    const label = this.getCurrentThoughtLevelLabel();
    if (!label) return model;
    return {
      ...model,
      _meta: { ...(model._meta ?? {}), [MODEL_THOUGHT_LEVEL_META_KEY]: label },
    };
  }

  /** Human-readable label of the currently selected thought-level / reasoning-effort option. */
  private getCurrentThoughtLevelLabel(): string | undefined {
    const opt = this.configOptions.find(
      (o) => o.category === 'thought_level' || o.id === 'reasoning_effort'
    );
    if (!opt || opt.type !== 'select') return undefined;
    return this.findSelectOptionName(opt.options, opt.currentValue);
  }

  /** Look up the human-readable label for a model value in the "model" select config option. */
  private findModelConfigOptionName(value: string): string | undefined {
    const modelConfigOption = this.findConfigOptionByCategory('model');
    if (!modelConfigOption || modelConfigOption.type !== 'select') return undefined;
    return this.findSelectOptionName(modelConfigOption.options, value);
  }

  /** Find the `name` of the matching option `value` in a select option list (flat or grouped). */
  private findSelectOptionName(
    options: acp.SessionConfigSelectOptions,
    value: acp.SessionConfigValueId
  ): string | undefined {
    for (const entry of options) {
      if ('value' in entry) {
        if (entry.value === value) return entry.name;
      } else {
        const found = entry.options.find((opt) => opt.value === value);
        if (found) return found.name;
      }
    }
    return undefined;
  }

  /**
   * Whether permission/sandbox mode changes should call protocol
   * session/set_mode directly instead of the generic config option API.
   */
  private shouldUseProtocolSetModeRouting(): boolean {
    return usesLegacyV1ProtocolSetMode(this.options.agentConfig);
  }

  async setSessionMode(sessionId: ACPSessionId, modeId: string) {
    this.logger.debug(`[${this.options.sessionId}] setSessionMode called (modeId=${modeId})`);
    this.ensureSessionMatch(sessionId);

    const modeConfigOption = !this.shouldUseProtocolSetModeRouting()
      ? this.findConfigOptionByCategory('mode')
      : undefined;
    if (modeConfigOption) {
      this.logger.debug(
        `[${this.options.sessionId}] Using setSessionConfigOption for mode (configId=${modeConfigOption.id} value=${modeId})`
      );
      try {
        await this.setSessionConfigOption(sessionId, modeConfigOption.id, modeId);
        this.logger.debug(
          `[${this.options.sessionId}] ACP session mode set via configOption: ${modeId}`
        );
        return;
      } catch (err) {
        this.logger.debug(
          `[${this.options.sessionId}] setSessionConfigOption failed for mode, falling back to legacy setSessionMode: ${err}`
        );
      }
    }

    this.logger.debug(
      `[${this.options.sessionId}] Calling connection.setSessionMode (modeId=${modeId})`
    );
    const v1Conn = this.resolveV1Connection();
    if (!v1Conn) {
      return;
    }
    await this.sessionRuntime.runTransportRetry(async () => {
      const setModePromise = v1Conn.setSessionMode({ sessionId, modeId });
      if (setModePromise) {
        await withSlowOperationWarning(
          setModePromise,
          this.logger,
          'connection.setSessionMode',
          this.options.sessionId
        );
      }
    }, 'setSessionMode');
    this.logger.debug(`[${this.options.sessionId}] ACP session mode set: ${modeId}`);
  }

  async unstable_setSessionModel(sessionId: ACPSessionId, modelId: string) {
    this.logger.debug(
      `[${this.options.sessionId}] unstable_setSessionModel called (modelId=${modelId})`
    );
    this.ensureSessionMatch(sessionId);

    const modelConfigOption = this.findConfigOptionByCategory('model');
    if (modelConfigOption) {
      this.logger.debug(
        `[${this.options.sessionId}] Using setSessionConfigOption for model (configId=${modelConfigOption.id} value=${modelId})`
      );
      try {
        const updatedConfigOptions = await this.setSessionConfigOption(
          sessionId,
          modelConfigOption.id,
          modelId
        );
        if (!updatedConfigOptions) return;
        this.currentModel = this.resolveModelInfo(modelId);
        this.logger.debug(
          `[${this.options.sessionId}] ACP session model set via configOption: ${modelId}`
        );
        return;
      } catch (error) {
        if (!this.legacySessionModelState || !isAcpMethodNotFoundError(error)) {
          throw error;
        }
        this.logger.debug(
          `[${this.options.sessionId}] setSessionConfigOption is unavailable; falling back to legacy session/set_model`
        );
      }
    }

    if (!this.legacySessionModelState) {
      throw new Error(
        `[ACP_MODEL_SWITCH_UNSUPPORTED] Agent reported neither a model config option nor legacy session models`
      );
    }

    const connection = this.connection;
    if (!connection) {
      throw new Error('[ACP_MODEL_SWITCH_UNSUPPORTED] ACP connection is not available');
    }
    const switched = await this.sessionRuntime.runTransportRetry(async () => {
      const requestPromise = connection.request<unknown, { sessionId: string; modelId: string }>(
        'session/set_model',
        { sessionId, modelId }
      );
      await withSlowOperationWarning(
        requestPromise,
        this.logger,
        'connection.request(session/set_model)',
        this.options.sessionId
      );
      return true;
    }, 'setSessionModel');
    if (!switched) return;
    this.currentModel = this.resolveModelInfo(modelId);
    this.logger.debug(
      `[${this.options.sessionId}] ACP session model set via legacy session/set_model: ${modelId}`
    );
  }

  /**
   * Side-effect-free `session/options` query when supported by a V2 agent (P2).
   * Returns `undefined` when the connected agent does not advertise `session.options`.
   */
  async querySessionOptions(cwd: string) {
    if (!this.ports?.discovery) return undefined;
    return await this.ports.discovery.queryOptions({ cwd });
  }

  /**
   * Archive or unarchive a session through the assembled `SessionArchivePort`
   * (V2 `session/archive` & `session/unarchive` ahead of `_lody/session/archive`).
   */
  async setSessionArchived(sessionId: ACPSessionId, archived: boolean): Promise<boolean> {
    if (!this.ports?.archive) return false;
    await this.ports.archive.setArchived({
      sessionId,
      cwd: this.sessionWorkdir ?? process.cwd(),
      archived,
    });
    return true;
  }

  /**
   * Update session title via V2 `session/set_title` when advertised (`session.title`).
   */
  async setSessionTitle(sessionId: ACPSessionId, title: string): Promise<boolean> {
    if (!this.ports?.titleSync) return false;
    await this.ports.titleSync.setTitle(sessionId, title);
    return true;
  }

  /**
   * Query session status via V2 `session/status` when advertised (`session.status`).
   */
  async getSessionStatus(sessionId: ACPSessionId) {
    if (!this.ports?.statusQuery) return undefined;
    return await this.ports.statusQuery.getStatus(sessionId);
  }

  private ensureSessionMatch(sessionId: ACPSessionId) {
    if (!this.acpSessionId) {
      throw new Error('ACP session has not been initialized yet.');
    }
    if (sessionId !== this.acpSessionId) {
      throw new Error(`Mismatched ACP session. Expected ${this.acpSessionId} but got ${sessionId}`);
    }
  }

  private resolvePath(inputPath: string): string {
    // Resolve relative paths against the session workdir so tools behave like the terminal.
    // `path.resolve(base, absolute)` returns the absolute path, so this works for both cases.
    const base = this.sessionWorkdir ?? process.cwd();
    return path.resolve(base, inputPath);
  }
}

function isUsageUpdate(
  update: unknown
): update is { sessionUpdate: 'usage_update'; size?: unknown; used?: unknown } {
  return (
    typeof update === 'object' &&
    update !== null &&
    'sessionUpdate' in update &&
    (update as { sessionUpdate?: unknown }).sessionUpdate === 'usage_update'
  );
}

const sliceTextByLines = (content: string, line: number | null, limit: number | null): string => {
  if (line === null && limit === null) return content;
  // ACP uses 1-based line numbers. We treat `line` as the first line to include.
  const lines = content.split(/\r?\n/);
  const start = Math.max((line ?? 1) - 1, 0);
  const end = limit !== null ? start + Math.max(limit, 0) : undefined;
  return lines.slice(start, end).join('\n');
};
