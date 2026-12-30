import { readAntigravityPromptUsage } from './antigravity-usage';
import { getCliEntrypoint, getCliNodeExecutable } from '@/lib/managed-daemon-release';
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
  LODY_TOOL_NAMES,
  type LodyExtensionCapabilities,
  type LodyElicitationMeta,
  type LodyGoalCapability,
  type LodySubagentSnapshot,
  type RateLimitsGetRequest,
  type RateLimitsSnapshot,
  type SessionUsageUpdate,
  type LodyPromptSuggestion,
} from 'acp-extension-core';
import {
  ACPSessionId,
  AssistantDirectiveStream,
  MODEL_THOUGHT_LEVEL_META_KEY,
  parseLodyMessagePhase,
  type MachineId,
  type AcpConfigOptionValue,
  type AcpCommandSummary,
  type AcpSessionNotification,
  type AgentConfigCliType,
  type ChatFailedCode,
  type SessionGoalAction,
  type SessionGoalContent,
  type SessionTurnInputConfig,
  parseSessionNotification,
  SessionContextWindowUsage,
  type SessionPromptCacheObservation,
  SessionId,
  resolveSessionImageMimeType,
  type WorkspaceId,
  type ModelInfo,
  parseAskUserQuestionElicitationRequest,
  buildAskUserQuestionElicitationResponse,
  formatMcpResolutionProblem,
  isAbsoluteMcpCommandPath,
  getServerNow,
  ACP_INIT_TIMEOUT_MS as DEFAULT_ACP_INIT_TIMEOUT_MS,
  ACP_NEW_SESSION_TIMEOUT_MS as DEFAULT_ACP_NEW_SESSION_TIMEOUT_MS,
} from '@lody/shared';
import {
  asAgentWireSessionId,
  rootSessionScope,
  type AgentProtocolVersion,
  type AgentSessionPorts,
  type BackgroundEntityRef,
  type DomainAvailableCommand,
  type DomainContentBlock,
  type DomainMcpServerConfig,
  type EstablishedAgentSession,
  type NegotiatedAgentCapabilities,
  type SessionActivitySnapshot,
  type SessionScope,
  type SubmissionOutcome,
} from '@lody/shared/agent-domain';
import { getLodyMcpHttpEndpoint } from '@/mcp/lody-mcp-http-server';
import {
  buildLodyMcpHttpHeaders,
  encodeBotToolsHeaderValue,
  encodeMemoryToolsHeaderValue,
  type BotToolsExposure,
  type LodyMcpHttpEndpoint,
} from '@/mcp/lody-mcp-http-protocol';
import {
  ACP_ERROR_CODES,
  isAcpInitialSessionConfigRejection,
  parseACPError,
} from '@/session/acp-error-classification';
import { TerminalManager, TerminalSpawnError } from '@/session/terminal-manager';
import { reportError } from 'src/utils/telemetry';
import { formatErrorMessage } from '@/utils/format-error';
import { LODY_AUTH_SITE_URL, LODY_AUTH_URL, LODY_SERVER_URL } from '@/utils/const';
import { startTraceSpan } from '@/utils/trace-span';
import {
  type AcpLauncher,
  type AcpSessionPath,
  captureAcpProtocolInitFailed,
  captureAcpSessionEstablishFailed,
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
import { resolveCommandFromPath } from '@lody/shared/node/process';
import { getCachedLoginShellEnvSyncLegacy } from './login-shell-env';
import { mergeLoginShellEnv, withDefaultAcpPathEntries } from './setting';
import type { SessionMcpCatalogSelector, SessionMcpMount } from './session-mcp-resolver';
import { WorkspaceSyncUnavailableError } from '@/lib/command-runtime';
import { isAntigravityServer } from './antigravity-background';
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
  parseLodyExtensionCapabilities,
  parseLodyExtensionMessage,
  parseLodySteeringCapability,
  resolveAuthoritativeSessionTitle,
} from './drivers/extensions/lody-extensions';
import { parseSorbetPromptCacheMeta } from './sorbet-prompt-cache';
import {
  negotiateWireDriverOnStream,
  type ProtocolVersionCacheStore,
} from './drivers/negotiate-connection';
import type * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import { assembleV1SessionPorts, type V1WireConnection } from './drivers/v1/v1-driver';
import {
  V1AntigravityPlanTracker,
  V1CodexRetryTracker,
  buildV1LegacyQuestionCompatMeta,
  getBuiltinToolPermissionOutcome,
  getV1DevinClientCapabilitiesMeta,
  getV1GrokClientIdentifier,
  readV1AntigravityVerificationError,
  normalizeV1AntigravityToolNotification,
  prefersV1ResumeOverLoad,
  resolveDefaultTerminalCapabilityEnabled,
  shouldDropV1DevinSubagentInternalUpdate,
  usesLegacyV1ProtocolSetMode,
} from './drivers/v1/quirks/v1-provider-quirks';
import {
  upliftV1ContentBlock,
  upliftV1NegotiatedCapabilities,
  upliftV1SessionNotification,
} from './drivers/v1/v1-uplift-mapper';
import { assembleV2SessionPorts, type V2WireConnection } from './drivers/v2/v2-driver';
import {
  asKnownV2,
  mapV2AvailableCommands,
  mapV2NegotiatedCapabilities,
  mapV2SessionNotification,
} from './drivers/v2/v2-event-mapper';
import {
  domainConfigOptionsToLegacy,
  projectEntityTransitionsToLegacyNotifications,
  toLegacyAuthMethods,
  toLegacyConfigOptions,
  toLegacyRequestPermission,
} from './drivers/v2/v2-legacy-compat';
import { registerOutOfProcessLodyMcpOverAcp } from './drivers/v2/mcp-over-acp-bridge';
import {
  AgentPromptRejectedBeforeInsertError,
  AgentPromptTransportAmbiguousError,
} from './runtime/session-runtime';
import { AgentSessionRuntimeLegacy } from './runtime/legacy-facade';

export { AcpTimeoutError } from './runtime/legacy-facade';

const isAssistantOutputUpdate = (notification: AcpSessionNotification): boolean => {
  const kind = notification.update.sessionUpdate;
  return (
    kind === 'agent_message_chunk' ||
    kind === 'agent_thought_chunk' ||
    kind === 'tool_call' ||
    kind === 'tool_call_update'
  );
};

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
  const parsed = parseACPError(error);
  return (
    parsed?.code === ACP_ERROR_CODES.AUTH_REQUIRED &&
    /authentication required/iu.test(parsed.message)
  );
}

/**
 * JSON-RPC `invalid request` (-32600): the agent answered and declined the call.
 * Distinct from a plain `Error` (connection closed) or any other code, which
 * mean we never got a verdict.
 */
function isAcpInvalidRequestError(error: unknown): boolean {
  return parseACPError(error)?.code === ACP_ERROR_CODES.INVALID_REQUEST;
}

function isAcpMethodNotFoundError(error: unknown): boolean {
  return parseACPError(error)?.code === ACP_ERROR_CODES.METHOD_NOT_FOUND;
}

export class AcpAuthenticationRequiredError extends Error {
  readonly code = -32000;
  readonly data: {
    readonly authMethods: readonly acp.AuthMethod[];
    readonly code?: ChatFailedCode;
  };

  constructor(
    public readonly authMethods: readonly acp.AuthMethod[],
    options?: { cause?: unknown; message?: string; failureCode?: ChatFailedCode }
  ) {
    super(
      options?.message ?? 'Authentication required',
      options?.cause !== undefined ? { cause: options.cause } : undefined
    );
    this.name = 'AcpAuthenticationRequiredError';
    this.data = {
      authMethods,
      ...(options?.failureCode ? { code: options.failureCode } : {}),
    };
  }
}

function withAbort<T>(promise: Promise<T>, abortPromise?: Promise<never>): Promise<T> {
  if (!abortPromise) {
    return promise;
  }
  return Promise.race([promise, abortPromise]);
}

async function raceWithAbortSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort: () => T | Promise<T>
): Promise<T> {
  if (!signal) return await promise;
  if (signal.aborted) return await onAbort();
  let listener: (() => void) | undefined;
  const abortRace = new Promise<T>((resolve, reject) => {
    listener = () => {
      Promise.resolve().then(onAbort).then(resolve, reject);
    };
    signal.addEventListener('abort', listener, { once: true });
  });
  try {
    return await Promise.race([promise, abortRace]);
  } finally {
    if (listener) signal.removeEventListener('abort', listener);
  }
}

const toCommandSummaries = (
  commands: readonly DomainAvailableCommand[] | undefined
): AcpCommandSummary[] | undefined =>
  commands?.map(({ kind, name, description, inputHint }) => ({
    name,
    ...(description ? { description } : {}),
    ...(kind === 'skill' ? { kind: 'skill' as const } : {}),
    ...(inputHint ? { inputHint } : {}),
  }));

const establishedSessionToLegacyResponse = (
  established: EstablishedAgentSession
): acp.NewSessionResponse => {
  const mappedCommands = toCommandSummaries(established.availableCommands);
  return {
    sessionId: established.sessionId as unknown as acp.SessionId,
    ...(established.configOptions !== undefined
      ? {
          configOptions: domainConfigOptionsToLegacy(
            established.configOptions
          ) as unknown as acp.SessionConfigOption[],
        }
      : {}),
    ...(established.legacyModes
      ? {
          modes: {
            currentModeId: established.legacyModes.currentModeId ?? '',
            availableModes: established.legacyModes.availableModes.map((m) => ({
              id: m.id,
              name: m.name,
              ...(m.description !== undefined ? { description: m.description } : {}),
            })),
          } as acp.SessionModeState,
        }
      : {}),
    ...(established.legacyModelState
      ? ({
          models: {
            currentModelId: established.legacyModelState.currentModelId ?? '',
            availableModels: (established.legacyModelState.availableModels ?? []).map((m) => ({
              modelId: m.modelId,
              name: m.name ?? m.modelId,
              ...(m.description !== undefined ? { description: m.description } : {}),
            })),
          },
        } as Record<string, unknown>)
      : {}),
    ...(mappedCommands !== undefined
      ? ({ availableCommands: mappedCommands } as Record<string, unknown>)
      : {}),
    ...(established.rawMeta ? { _meta: established.rawMeta } : {}),
  };
};

type ActiveTransportBase = {
  readonly ports: AgentSessionPorts;
  readonly capabilities: NegotiatedAgentCapabilities;
  readonly lodyCapabilities: LodyExtensionCapabilities;
  readonly agentInfo: acp.Implementation | undefined;
  readonly authMethods: readonly acp.AuthMethod[];
  readonly supportsHttpMcp: boolean;
  readonly supportsResume: boolean;
  readonly supportsClose: boolean;
  readonly supportsDelete: boolean;
  readonly supportsFork: boolean;
  readonly supportsForkAtTurn: boolean;
  readonly supportsAdditionalDirectories: boolean;
  readonly closeListener: () => void;
};

type ActiveTransport =
  | { readonly kind: 'disconnected' }
  | (ActiveTransportBase & {
      readonly kind: 'v1';
      readonly connection: V1WireConnection;
      readonly supportsLoadSession: boolean;
      readonly acknowledgedSteer: AcknowledgedSteerCapability | null;
    })
  | (ActiveTransportBase & {
      readonly kind: 'v2';
      readonly connection: V2WireConnection;
      readonly acknowledgedSteer: AcknowledgedSteerCapability;
      mcpBridgeRegistration: v2.McpServerRegistration | null;
    });

type StartupAnalyticsProps = {
  cliType?: AgentConfigCliType;
  agentType?: string;
  launcher?: AcpLauncher;
  isResume: boolean;
  sessionId: SessionId;
  workspaceId?: WorkspaceId;
};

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

export type AgentSessionWarning = {
  message: string;
  source?: string;
  /** For local-worktree base notices: the Git ref the worktree started from. */
  branch?: string;
  /**
   * True for what an agent reports about the machine or its own setup each time
   * it opens a session: a missing sandbox tool, a plugin that did not load. The
   * host tells it once instead of repeating it in every conversation.
   */
  machineCondition?: boolean;
};

/** Notice sources an agent sends while opening a session, before any work of this conversation. */
const MACHINE_CONDITION_NOTICE_SOURCES: ReadonlySet<string> = new Set([
  'sandboxUnavailable',
  'configWarning',
]);

const agentNoticeWarning = (message: string, source: string | undefined): AgentSessionWarning => ({
  message,
  ...(source ? { source } : {}),
  ...(source && MACHINE_CONDITION_NOTICE_SOURCES.has(source) ? { machineCondition: true } : {}),
});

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
  /** Antigravity verification banner intercepted for this prompt. */
  antigravityVerificationMessage?: string;
  /** Assistant content already forwarded for this prompt. */
  sawAssistantOutput?: boolean;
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

/**
 * Unstable ACP `sessionCapabilities.systemPrompt`: an object (`{}`) means the agent
 * accepts an `append` client system prompt; omitted or `null` means it does not.
 * The pinned SDK types predate the field, so it is read structurally.
 */
export function readSystemPromptCapability(sessionCapabilities: unknown): boolean {
  if (!isRecord(sessionCapabilities)) return false;
  const capability = sessionCapabilities.systemPrompt;
  return isRecord(capability) && !Array.isArray(capability);
}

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
  resolveWorktreeProject?: () => Promise<LodyWorktreeProject | undefined>;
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
   * Client system prompt sent as standard ACP `systemPrompt` (append mode) on every
   * session establishment: new, load, resume and fork. Requires the agent to
   * advertise `sessionCapabilities.systemPrompt`; startup fails otherwise, and the
   * text is never moved into a user message.
   */
  systemPrompt?: string;
  /** Controls Bot-only MCP tool exposure (`true` = full interactive chat, `'trigger'` = lean headless trigger). */
  botTools?: BotToolsExposure;
  /** Exposes built-in `lody_memory_*` MCP tools when the session is bound to a Lody Memory repository. */
  memoryTools?: boolean;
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
    request: acp.RequestPermissionRequest,
    signal?: AbortSignal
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
  /** Shared version cache store (`(agentIdentityKey, versionKey) -> 1 | 2`). */
  versionCache?: ProtocolVersionCacheStore;
  /** Resolved agent binary/package version key for `ProtocolVersionCache`. */
  agentVersionKey?: string;
  /** Optional Effect layer override (e.g. `TestClock`) for the L3 `AgentSessionRuntime`. */
  runtimeLayer?: Layer.Layer<never>;
}

/** See {@link AgentClient.getNativeWork}. */
export type NativeAgentWork = 'running' | 'requires_action' | 'background' | null;

const classifyBackgroundSubagents = (
  background: readonly BackgroundEntityRef[],
  childSnapshots: ReadonlyMap<string, SessionActivitySnapshot>,
  visited: Set<string>
): 'running' | 'requires_action' | null => {
  let requiresAction = false;
  for (const entry of background) {
    if (entry.kind !== 'subagent' || visited.has(entry.id)) continue;
    visited.add(entry.id);
    const child = childSnapshots.get(entry.id);
    if (!child || child.state === 'running') {
      return 'running';
    }
    if (child.state === 'requires_action') {
      requiresAction = true;
    }
    const nested = classifyBackgroundSubagents(child.background, childSnapshots, visited);
    if (nested === 'running') {
      return 'running';
    }
    if (nested === 'requires_action') {
      requiresAction = true;
    }
  }
  return requiresAction ? 'requires_action' : null;
};

const deriveNativeWork = (
  snapshot: SessionActivitySnapshot,
  childSnapshots: ReadonlyMap<string, SessionActivitySnapshot>
): NativeAgentWork => {
  const subagentState = classifyBackgroundSubagents(snapshot.background, childSnapshots, new Set());
  if (snapshot.state === 'running' || subagentState === 'running') {
    return 'running';
  }
  if (snapshot.state === 'requires_action' || subagentState === 'requires_action') {
    return 'requires_action';
  }
  return snapshot.background.length > 0 ? 'background' : null;
};

export type AcpWriteTextFileEvidence = {
  readonly path: string;
  readonly oldText: string | null;
  readonly newText: string;
};

// Self-heal legacy/external image blocks before crossing the ACP V1 wire.
const healWireImageBlocks = (blocks: acp.ContentBlock[]): acp.ContentBlock[] =>
  blocks.map((block) =>
    block.type === 'image'
      ? {
          ...block,
          mimeType: resolveSessionImageMimeType({ base64: block.data }, block.mimeType),
        }
      : block
  );

export class AgentClient {
  private transport: ActiveTransport = { kind: 'disconnected' };
  private notifiedNativeWork: NativeAgentWork = null;
  private readonly sessionRuntime: AgentSessionRuntimeLegacy;
  private readonly codexRetryTracker: V1CodexRetryTracker;
  private readonly antigravityPlanTracker = new V1AntigravityPlanTracker();
  private readonly assistantDirectiveStream = new AssistantDirectiveStream();
  private bufferedDirectiveChunk: {
    readonly sessionId: acp.SessionId;
    readonly messageId?: string;
    readonly phase?: 'commentary' | 'final_answer';
    readonly meta?: Record<string, unknown> | null;
  } | null = null;
  logger: Logger;
  private readonly terminalManager: TerminalManager;
  private readonly terminalEnabled: boolean;
  private acpSessionId: string | null = null;
  private systemPromptSupported = false;
  /** `realpath` of the workdir, negotiated with Antigravity as the ACP `cwd`. */
  private antigravitySessionCwd: string | null = null;
  private readonly subagentSnapshots = new Map<string, LodySubagentSnapshot>();
  private readonly devinSubagentTaskIds = new Set<string>();
  /** Edit-and-resend candidates' MCP mounts, applied only when one is adopted. */
  private readonly preparedMcpMounts = new WeakMap<acp.NewSessionResponse, SessionMcpMount>();
  private worktreeProject?: LodyWorktreeProject;
  private additionalDirectories: string[] = [];
  private authenticationRequired = false;
  private readonly steerApplicationWaiters = new Map<string, SteerApplicationWaiter>();
  private activePromptCompletion: ActivePromptCompletion | null = null;
  private readonly pendingPrompts = new Set<Promise<unknown>>();
  private inboundSeq = 0;
  private pendingConfigSeq = 0;
  private configVersionSeq = 0;
  private readonly inFlightConfigSeqs = new Set<number>();
  private readonly optionVersionSeq = new Map<string, number>();
  private readonly categoryVersionSeq = new Map<string, number>();
  private readonly retainedCategoryValues = new Map<string, AcpConfigOptionValue>();
  private sessionWorkdir: string | null = null;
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
  private latestPromptCacheObservation: SessionPromptCacheObservation | undefined;
  getAutomationObservations() {
    return {
      capacity: this.latestCapacityObservation,
      context: this.latestContextObservation,
      promptCache: this.latestPromptCacheObservation,
    };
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
      (synthetic) => this.emitSessionUpdate(synthetic)
    );
  }

  private flushAssistantDirectiveStream(): void {
    const rest = this.assistantDirectiveStream.flush();
    const meta = this.bufferedDirectiveChunk;
    this.bufferedDirectiveChunk = null;
    if (!rest || !meta) return;
    this.options.onUpdateMessage({
      sessionId: meta.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: rest },
        ...(meta.messageId !== undefined ? { messageId: meta.messageId } : {}),
        ...(meta.meta !== undefined ? { _meta: meta.meta } : {}),
      },
    } as AcpSessionNotification);
  }

  private emitSessionUpdate(notification: AcpSessionNotification): void {
    const { update } = notification;
    if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
      const messageId =
        'messageId' in update && typeof update.messageId === 'string'
          ? update.messageId
          : undefined;
      const phase = parseLodyMessagePhase(update._meta);
      const prev = this.bufferedDirectiveChunk;
      if (
        prev &&
        (prev.sessionId !== notification.sessionId ||
          prev.messageId !== messageId ||
          prev.phase !== phase)
      ) {
        this.flushAssistantDirectiveStream();
      }
      this.bufferedDirectiveChunk = {
        sessionId: notification.sessionId,
        messageId,
        phase,
        meta: update._meta,
      };
      const filtered = this.assistantDirectiveStream.push(update.content.text);
      if (filtered.length === 0) return;
      this.options.onUpdateMessage({
        ...notification,
        update: {
          ...update,
          content: { ...update.content, text: filtered },
        },
      });
      return;
    }

    this.flushAssistantDirectiveStream();
    this.options.onUpdateMessage(notification);
  }

  private disposeActiveTransport(): void {
    this.notifiedNativeWork = null;
    this.inFlightConfigSeqs.clear();
    this.assistantDirectiveStream.reset();
    this.bufferedDirectiveChunk = null;
    if (this.transport.kind === 'disconnected') return;
    const prev = this.transport;
    this.transport = { kind: 'disconnected' };
    prev.connection.signal?.removeEventListener('abort', prev.closeListener);
    if (prev.kind === 'v2') {
      void prev.mcpBridgeRegistration?.dispose().catch(() => {});
    }
    this.antigravityPlanTracker.clear();
    prev.connection.close();
  }

  /** Negotiated ACP protocol version (`2` or `1`) once connected. */
  getProtocolVersion(): AgentProtocolVersion | null {
    return this.transport.kind === 'disconnected'
      ? null
      : this.transport.connection.protocolVersion;
  }

  /** Assembled protocol-agnostic `AgentSessionPorts` for the active session, once initialized. */
  getSessionPorts(): AgentSessionPorts | null {
    return this.transport.kind === 'disconnected' ? null : this.transport.ports;
  }

  /** Uplifted `NegotiatedAgentCapabilities` from handshake negotiation. */
  getNegotiatedCapabilities(): NegotiatedAgentCapabilities | null {
    return this.transport.kind === 'disconnected' ? null : this.transport.capabilities;
  }

  /** Access the underlying L3 `AgentSessionRuntimeLegacy` facade. */
  getSessionRuntime(): AgentSessionRuntimeLegacy {
    return this.sessionRuntime;
  }

  /** Unblock-before-join teardown of the L3 `AgentSessionRuntime` and active wire transport. */
  async shutdownRuntime(): Promise<void> {
    const active = this.transport;
    await this.sessionRuntime.shutdown(
      active.kind !== 'disconnected'
        ? {
            drainBudgetMs: 250,
            closeWireTransport: () =>
              Effect.sync(() => {
                this.disposeActiveTransport();
              }),
          }
        : undefined
    );
    this.disposeActiveTransport();
  }

  /**
   * Called by L4 `Session` when the ACP agent child process exits unexpectedly
   * (even if a grandchild keeps stdout open and prevents SDK EOF): marks active
   * subagents disconnected, disposes the wire transport so `isCreated()` becomes
   * false and pending RPCs unblock, and aborts any active foreground turn waiter.
   */
  handleUnexpectedProcessExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.transport.kind === 'disconnected') return;
    this.markSubagentsDisconnected();
    this.disposeActiveTransport();
    const reason =
      signal !== null
        ? `ACP connection closed: agent process terminated by signal ${signal}`
        : `ACP connection closed: agent process exited unexpectedly with code ${code ?? 'unknown'}`;
    void this.sessionRuntime.abortActiveTurns(new Error(reason)).catch(() => {});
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
    if (this.transport.kind !== 'disconnected' && this.transport.supportsHttpMcp) {
      const endpoint = (this.options.mcpHttpEndpointOverride ?? getLodyMcpHttpEndpoint)();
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
              botTools: this.options.botTools,
              memoryTools: this.options.memoryTools,
            }),
          },
        ];
      }
    }

    const cliEntrypoint = getCliEntrypoint();
    if (!cliEntrypoint) {
      return [];
    }
    const botToolsEnvValue = encodeBotToolsHeaderValue(this.options.botTools);
    const memoryToolsEnvValue = encodeMemoryToolsHeaderValue(this.options.memoryTools);
    const env = [
      { name: 'LODY_MCP_SESSION_ID', value: this.options.sessionId },
      { name: 'LODY_MCP_WORKSPACE_ID', value: this.options.workspaceId },
      { name: 'LODY_MCP_MACHINE_ID', value: this.options.machineId },
      { name: 'LODY_MCP_WORKDIR', value: workdir },
      ...(botToolsEnvValue ? [{ name: 'LODY_MCP_BOT', value: botToolsEnvValue }] : []),
      ...(memoryToolsEnvValue ? [{ name: 'LODY_MCP_MEMORY', value: memoryToolsEnvValue }] : []),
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
        http: this.transport.kind !== 'disconnected' && this.transport.supportsHttpMcp,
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
  private async bridgeAskUserQuestionElicitation(args: {
    readonly params: unknown;
    readonly sessionId: string;
    readonly includeLegacyCompatMeta: boolean;
    readonly signal?: AbortSignal;
  }): Promise<acp.CreateElicitationResponse> {
    if (args.signal?.aborted) return { action: 'cancel' };
    const elicitation = parseAskUserQuestionElicitationRequest(
      args.params as acp.CreateElicitationRequest,
      this.isAntigravityServer() ? 'antigravity' : undefined
    );
    if (!elicitation) {
      this.logger.debug(
        `[${this.options.sessionId}] Declining unsupported elicitation (mode=${(args.params as { mode?: unknown })?.mode})`
      );
      return { action: 'decline' };
    }

    const requestId = randomUUID();
    const toolCallId =
      typeof (args.params as { toolCallId?: unknown })?.toolCallId === 'string'
        ? ((args.params as { toolCallId?: string }).toolCallId as string)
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
    const legacyQuestionMeta = args.includeLegacyCompatMeta
      ? buildV1LegacyQuestionCompatMeta(this.options.agentConfig, elicitation, autoResolveAt)
      : {};

    const syntheticRequest: acp.RequestPermissionRequest = {
      sessionId: (this.acpSessionId ?? args.sessionId) as acp.SessionId,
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
        ...(!args.includeLegacyCompatMeta ? { 'ai.lody/elicitation': lodyElicitation } : {}),
        lody: { elicitation: lodyElicitation },
        ...legacyQuestionMeta,
      },
    };

    this.logger.debug(
      `[${this.options.sessionId}] Bridging AskUserQuestion elicitation (toolCallId=${toolCallId ?? '<none>'}, questions=${elicitation.meta.questions.length})`
    );
    const answerPromise = this.options
      .onRequestPermission(requestId, syntheticRequest, args.signal)
      .then((res) => buildAskUserQuestionElicitationResponse(elicitation, res));

    return await raceWithAbortSignal(answerPromise, args.signal, () => ({ action: 'cancel' }));
  }

  async unstable_createElicitation(
    params: acp.CreateElicitationRequest,
    signal?: AbortSignal
  ): Promise<acp.CreateElicitationResponse> {
    if (!this.isKnownSubagentInteraction(params._meta)) return { action: 'decline' };
    const sessionId = (params as { sessionId?: unknown }).sessionId;
    if (typeof sessionId !== 'string') return { action: 'decline' };
    this.ensureSessionMatch(sessionId as ACPSessionId);
    return await this.bridgeAskUserQuestionElicitation({
      params,
      sessionId,
      includeLegacyCompatMeta: true,
      signal,
    });
  }
  private static isConfigSelectionUpdate(kind: string): boolean {
    return kind === 'config_option_update' || kind === 'current_mode_update';
  }

  private readonly recordInboundUpdate = (kind: string, sessionId?: string): number => {
    const seq = ++this.inboundSeq;
    if (
      AgentClient.isConfigSelectionUpdate(kind) &&
      (sessionId === undefined || this.acpSessionId === null || sessionId === this.acpSessionId)
    ) {
      this.pendingConfigSeq = seq;
      this.inFlightConfigSeqs.add(seq);
    }
    return seq;
  };

  private commitConfigAuthority(): number {
    const seq = ++this.inboundSeq;
    this.configVersionSeq = seq;
    this.optionVersionSeq.clear();
    this.categoryVersionSeq.clear();
    this.retainedCategoryValues.clear();
    return seq;
  }

  private commitPartialOptionAuthority(configId: string, value: AcpConfigOptionValue): number {
    const seq = ++this.inboundSeq;
    this.optionVersionSeq.set(configId, seq);
    const matching = this.configOptions.find((opt) => opt.id === configId);
    if (matching?.category) {
      this.categoryVersionSeq.set(matching.category, seq);
      this.retainedCategoryValues.set(matching.category, value);
    }
    return seq;
  }

  private commitPartialCategoryAuthority(
    category: string,
    value: AcpConfigOptionValue,
    configId?: string
  ): number {
    const seq = ++this.inboundSeq;
    this.categoryVersionSeq.set(category, seq);
    this.retainedCategoryValues.set(category, value);
    if (configId) {
      this.optionVersionSeq.set(configId, seq);
    }
    return seq;
  }

  private optionWatermarkFor(id: string, category?: string | null): number {
    return Math.max(
      this.configVersionSeq,
      this.optionVersionSeq.get(id) ?? 0,
      category ? (this.categoryVersionSeq.get(category) ?? 0) : 0
    );
  }

  private applyInboundConfigOptionsAtSeq(
    incomingOptions: readonly acp.SessionConfigOption[],
    seq: number
  ): void {
    const merged = incomingOptions.map((option) => {
      const watermark = this.optionWatermarkFor(option.id, option.category);
      if (seq >= watermark) {
        return option;
      }
      const retainedValue =
        this.configOptionValues[option.id] ??
        (option.category ? this.retainedCategoryValues.get(option.category) : undefined);
      if (option.type === 'select' && typeof retainedValue === 'string') {
        return { ...option, currentValue: retainedValue };
      }
      if (option.type === 'boolean' && typeof retainedValue === 'boolean') {
        return { ...option, currentValue: retainedValue };
      }
      return option;
    });
    this.configVersionSeq = Math.max(this.configVersionSeq, seq);
    this.applyConfigOptionsState(merged, true);
  }

  hasPendingConfigUpdates(): boolean {
    return this.inFlightConfigSeqs.size > 0 || this.pendingConfigSeq > this.configVersionSeq;
  }

  async sessionUpdate(params: acp.SessionNotification, receivedSeq?: number) {
    const seq =
      receivedSeq ??
      this.recordInboundUpdate(params.update.sessionUpdate, params.sessionId as unknown as string);
    try {
      await this.sessionRuntime.awaitSteerBarrier();
      if (
        this.acpSessionId !== null &&
        (params.sessionId as unknown as string) !== this.acpSessionId
      ) {
        this.logger.debug(
          `[${this.options.sessionId}] Dropping update for detached ACP session: ${params.sessionId}`
        );
        return;
      }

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

      const isAntigravity = this.isAntigravityServer();
      const normalized = normalizeV1AntigravityToolNotification(
        parseSessionNotification(params),
        isAntigravity
      );
      if (this.activePromptCompletion !== null) {
        const verificationMessage = readV1AntigravityVerificationError(normalized, isAntigravity);
        if (verificationMessage && !this.activePromptCompletion.sawAssistantOutput) {
          this.activePromptCompletion.antigravityVerificationMessage = verificationMessage;
          this.logger.debug(
            `[${this.options.sessionId}] Intercepted Antigravity account verification error`
          );
          return;
        }
        if (isAssistantOutputUpdate(normalized)) {
          this.activePromptCompletion.sawAssistantOutput = true;
        }
      }
      const planTranslation = this.antigravityPlanTracker.translate(normalized, isAntigravity);
      if (planTranslation.kind === 'drop') {
        return;
      }
      const notification =
        planTranslation.kind === 'replace' ? planTranslation.notification : normalized;
      const isConfigSelection = AgentClient.isConfigSelectionUpdate(
        notification.update.sessionUpdate
      );
      if (isConfigSelection && seq < this.configVersionSeq) {
        return;
      }

      if (notification.update.sessionUpdate === 'available_commands_update') {
        this.availableCommands = notification.update.availableCommands.map(
          ({ name, description }) => ({
            name,
            description: description ?? undefined,
          })
        );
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
        if (
          this.acpSessionId !== null &&
          (params.sessionId as unknown as string) !== this.acpSessionId
        ) {
          this.logger.debug(
            `[${this.options.sessionId}] Dropping post-ingest update for detached ACP session: ${params.sessionId}`
          );
          return;
        }
      }

      if (isConfigSelection) {
        if (seq < this.configVersionSeq) {
          return;
        }
        if (notification.update.sessionUpdate === 'config_option_update') {
          this.applyInboundConfigOptionsAtSeq(notification.update.configOptions, seq);
        } else if (notification.update.sessionUpdate === 'current_mode_update') {
          const modeOption = this.findConfigOptionByCategory('mode');
          const modeWatermark = modeOption
            ? this.optionWatermarkFor(modeOption.id, 'mode')
            : Math.max(this.configVersionSeq, this.categoryVersionSeq.get('mode') ?? 0);
          if (seq < modeWatermark) {
            return;
          }
          this.configVersionSeq = Math.max(this.configVersionSeq, seq);
          if (modeOption) {
            this.optionVersionSeq.set(modeOption.id, seq);
            this.retainLegacyConfigOptionValue(modeOption.id, notification.update.currentModeId);
          }
        }
      }

      this.emitSessionUpdate(notification);
      return;
    } finally {
      this.inFlightConfigSeqs.delete(seq);
    }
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
      this.options.onAgentWarning?.(agentNoticeWarning(notice.message, notice.source));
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

  private isAcceptedV2SessionId(wireSessionId: string): boolean {
    if (this.acpSessionId === null) {
      return true;
    }
    if (wireSessionId === this.acpSessionId) {
      return true;
    }
    return this.sessionRuntime.isKnownSessionSync(asAgentWireSessionId(wireSessionId));
  }

  private resolveStdioMcpEnv(): NodeJS.ProcessEnv {
    let shellEnv: NodeJS.ProcessEnv | undefined;
    try {
      shellEnv = getCachedLoginShellEnvSyncLegacy();
    } catch {
      shellEnv = undefined;
    }
    return withDefaultAcpPathEntries(
      mergeLoginShellEnv(process.env, shellEnv),
      this.options.agentConfig?.agentType
    );
  }

  private convertAcpMcpServersToDomain(
    servers: readonly acp.McpServer[]
  ): readonly DomainMcpServerConfig[] {
    const out: DomainMcpServerConfig[] = [];
    const needsV2StdioPath =
      this.transport.kind === 'v2' && this.transport.capabilities.mcpTransports.stdio;
    let stdioEnv: NodeJS.ProcessEnv | undefined;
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
        if (
          s.name === 'lody' &&
          this.transport.kind === 'v2' &&
          !this.transport.supportsHttpMcp &&
          this.transport.mcpBridgeRegistration !== null
        ) {
          out.push({
            type: 'acp',
            name: this.transport.mcpBridgeRegistration.declaration.name,
            serverId: this.transport.mcpBridgeRegistration.declaration.serverId,
          });
          continue;
        }
        let command = s.command;
        if (needsV2StdioPath) {
          const trimmed = command.trim();
          if (isAbsoluteMcpCommandPath(trimmed)) {
            command = trimmed;
          } else {
            const isBare = trimmed.length > 0 && !trimmed.includes('\0') && !/[\\/]/u.test(trimmed);
            const resolved = isBare
              ? resolveCommandFromPath(trimmed, {
                  env: (stdioEnv ??= this.resolveStdioMcpEnv()),
                })
              : null;
            if (!resolved) {
              const message = formatMcpResolutionProblem({
                kind: 'unresolvable_stdio_command',
                name: s.name,
                command: s.command,
                reason: isBare ? 'not_found_in_path' : 'not_absolute_path',
              });
              this.logger.warn(`[${this.options.sessionId}] ${message}`);
              this.options.onAgentWarning?.({ message, source: 'configWarning' });
              continue;
            }
            command = resolved;
          }
        }
        out.push({
          type: 'stdio',
          name: s.name,
          command,
          args: s.args ?? [],
          env: (s.env ?? []).map((e) => ({ name: e.name, value: e.value })),
        });
      }
    }
    return out;
  }

  private expandLeadingSlashSkillBlocks(
    blocks: readonly DomainContentBlock[]
  ): readonly DomainContentBlock[] {
    if (
      this.transport.kind === 'disconnected' ||
      !this.transport.capabilities.promptContent.skillBlock ||
      blocks.length === 0
    ) {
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

  private async v2SessionUpdate(
    params: v2.UpdateSessionNotification,
    receivedSeq?: number
  ): Promise<void> {
    const seq =
      receivedSeq ?? this.recordInboundUpdate(params.update.sessionUpdate, params.sessionId);
    try {
      await this.sessionRuntime.awaitSteerBarrier();
      if (!this.isAcceptedV2SessionId(params.sessionId)) {
        this.logger.debug(
          `[${this.options.sessionId}] Dropping V2 update for detached ACP session: ${params.sessionId}`
        );
        return;
      }

      const update = asKnownV2(params.update);
      const isInitialRootSession =
        this.acpSessionId === null || params.sessionId === this.acpSessionId;
      if (
        isInitialRootSession &&
        update.sessionUpdate === 'config_option_update' &&
        seq < this.configVersionSeq
      ) {
        return;
      }
      const resolvedScope = await this.sessionRuntime.resolveSessionScope(
        asAgentWireSessionId(params.sessionId)
      );
      if (!this.isAcceptedV2SessionId(params.sessionId)) {
        return;
      }
      if (
        (this.acpSessionId === null || params.sessionId === this.acpSessionId) &&
        update.sessionUpdate === 'config_option_update' &&
        seq < this.configVersionSeq
      ) {
        return;
      }

      const domainEvents = mapV2SessionNotification(params, () => resolvedScope);
      const transitions =
        domainEvents.length > 0 ? await this.sessionRuntime.ingestEvents(domainEvents) : [];
      if (!this.isAcceptedV2SessionId(params.sessionId)) {
        return;
      }
      const rootSessionId = this.acpSessionId ?? params.sessionId;
      const isRootSession = this.acpSessionId === null || params.sessionId === this.acpSessionId;
      const isRootConfigUpdate = isRootSession && update.sessionUpdate === 'config_option_update';
      if (isRootConfigUpdate && seq < this.configVersionSeq) {
        return;
      }

      if (update.sessionUpdate === 'state_update') {
        this.syncNativeWorkNotification();
        return;
      }

      if (update.sessionUpdate === 'subagent_update' && update.state !== undefined) {
        this.syncNativeWorkNotification();
      }

      if (isRootSession) {
        if (update.sessionUpdate === 'usage_update') {
          this.handleUsageUpdate(update);
          return;
        }

        if (update.sessionUpdate === 'notice') {
          if (update.severity === 'warning' || update.severity === 'error') {
            const structuredNotice = decodeNoticeFromSessionInfoMeta(
              update._meta as Record<string, unknown> | null | undefined
            );
            const source = structuredNotice?.source ?? 'agentNotice';
            const message =
              structuredNotice?.message ??
              (update.description ? `${update.title}: ${update.description}` : update.title);
            this.options.onAgentWarning?.(agentNoticeWarning(message, source));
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
                  ): b is Extract<
                    ReturnType<typeof asKnownV2<v2.ContentBlock>>,
                    { type: 'text' }
                  > => b.type === 'text'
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
          this.availableCommands = toCommandSummaries(
            mapV2AvailableCommands(update.availableCommands)
          );
        }

        if (isRootConfigUpdate) {
          this.applyInboundConfigOptionsAtSeq(
            toLegacyConfigOptions(update.configOptions) as unknown as acp.SessionConfigOption[],
            seq
          );
        }
      }

      const projected = projectEntityTransitionsToLegacyNotifications(transitions, rootSessionId);
      for (const notification of projected) {
        if (isRootSession && notification.update.sessionUpdate !== 'subagent_event') {
          this.handleGoalSessionInfoUpdate(notification);
          this.handleCodexWarningSessionInfoUpdate(notification);
          this.handleAgentSessionTitleUpdate(notification);
          if (this.handleImageGenerationNotification(notification)) {
            continue;
          }
        }
        this.emitSessionUpdate(notification);
      }
    } finally {
      this.inFlightConfigSeqs.delete(seq);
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
    const legacyRequest = {
      ...toLegacyRequestPermission(requestId, params),
      sessionId: (this.acpSessionId ?? params.sessionId) as acp.SessionId,
    } as acp.RequestPermissionRequest;

    const response = await raceWithAbortSignal(
      this.options.onRequestPermission(requestId, legacyRequest, signal),
      signal,
      () => ({ outcome: { outcome: 'cancelled' } })
    );
    return response as v2.RequestPermissionResponse;
  }

  private async v2CreateElicitation(
    params: v2.CreateElicitationRequest,
    signal: AbortSignal
  ): Promise<v2.CreateElicitationResponse> {
    const rawSessionId = (params as { sessionId?: unknown }).sessionId;
    if (typeof rawSessionId !== 'string' || !this.isAcceptedV2SessionId(rawSessionId)) {
      return { action: 'decline' };
    }
    return (await this.bridgeAskUserQuestionElicitation({
      params,
      sessionId: rawSessionId,
      includeLegacyCompatMeta: false,
      signal,
    })) as v2.CreateElicitationResponse;
  }

  private get lodyCapabilities(): LodyExtensionCapabilities {
    return this.transport.kind === 'disconnected' ? {} : this.transport.lodyCapabilities;
  }

  isCreated(): boolean {
    return this.transport.kind !== 'disconnected';
  }

  supportsAcknowledgedSteer(): boolean {
    return this.transport.kind !== 'disconnected' && this.transport.acknowledgedSteer !== null;
  }

  getAuthMethods(): readonly acp.AuthMethod[] {
    return this.transport.kind === 'disconnected' ? [] : this.transport.authMethods;
  }

  isAuthenticationRequired(): boolean {
    return this.authenticationRequired;
  }

  getAcknowledgedSteerCapability(): AcknowledgedSteerCapability | null {
    return this.transport.kind === 'disconnected' ? null : this.transport.acknowledgedSteer;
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
    return this.lodyCapabilities.rateLimits;
  }

  async getRateLimits(request: RateLimitsGetRequest = {}): Promise<RateLimitsSnapshot> {
    if (this.lodyCapabilities.rateLimits?.query !== true) {
      throw new Error('[ACP_RATE_LIMITS_UNSUPPORTED] Agent did not advertise rate-limit queries');
    }
    if (this.transport.kind === 'disconnected' || !this.transport.ports.queryRateLimits) {
      throw new Error('[ACP_RATE_LIMITS_UNAVAILABLE] ACP connection is not initialized');
    }
    return (await this.transport.ports.queryRateLimits(request)) as RateLimitsSnapshot;
  }

  async cancelSubagent(taskId: string, reason?: string): Promise<void> {
    const sessionId = this.acpSessionId;
    if (!sessionId || this.transport.kind === 'disconnected') {
      throw new Error('[ACP_SUBAGENT_UNAVAILABLE] ACP session is not connected');
    }
    const isV2Child =
      this.transport.kind === 'v2' &&
      (await this.sessionRuntime.isChildSession(asAgentWireSessionId(taskId)));
    if (!isV2Child && this.lodyCapabilities.subagents?.cancel !== true) {
      throw new Error('[ACP_SUBAGENT_UNSUPPORTED] Agent did not advertise subagent management');
    }
    if (!this.transport.ports.cancelSubagent) {
      throw new Error('[ACP_SUBAGENT_UNSUPPORTED] Agent did not advertise subagent management');
    }
    await this.transport.ports.cancelSubagent(asAgentWireSessionId(sessionId), {
      ...(isV2Child ? { childSessionId: asAgentWireSessionId(taskId) } : {}),
      subagentId: taskId,
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  getGoalCapability(): LodyGoalCapability | undefined {
    return this.lodyCapabilities.goal;
  }

  resolveGoalActionTransport(action: SessionGoalAction): GoalActionTransport | null {
    return resolveGoalActionTransport(this.lodyCapabilities.goal, action);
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
    const goalPort = this.transport.kind === 'disconnected' ? undefined : this.transport.ports.goal;
    if (!sessionId || !goalPort) {
      throw new Error('[ACP_GOAL_UNAVAILABLE] ACP session is not connected');
    }
    const result = await goalPort.sendStatusAction(
      asAgentWireSessionId(sessionId),
      action as Extract<SessionGoalAction, 'pause' | 'clear'>
    );
    const goalStatus = result.goal?.status ?? 'none';
    this.logger.debug(`[${this.options.sessionId}] Goal ${action} applied (status=${goalStatus})`);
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
      this.lodyCapabilities.goal,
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
    const rootSessionId = this.acpSessionId;
    if (!rootSessionId) return;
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
        sessionId: rootSessionId,
        update: {
          sessionUpdate: 'subagent_event',
          event: { version: 1, sessionId: rootSessionId, runId, type: 'snapshot', snapshot },
        },
      });
    }
    void this.sessionRuntime
      .markSubagentsDisconnected()
      .then((transitions) => {
        if (transitions.length === 0) return;
        for (const notification of projectEntityTransitionsToLegacyNotifications(
          transitions,
          rootSessionId
        )) {
          this.options.onUpdateMessage(notification);
        }
      })
      .catch(() => {});
  }

  private isKnownSubagentInteraction(meta: Record<string, unknown> | null | undefined): boolean {
    const lody = meta?.lody;
    if (!lody || typeof lody !== 'object' || !('subagentRunId' in lody)) return true;
    if (typeof lody.subagentRunId !== 'string') return false;
    const snapshot = this.subagentSnapshots.get(lody.subagentRunId);
    return (
      this.lodyCapabilities.subagentEvents?.version === 1 &&
      snapshot !== undefined &&
      (snapshot.state === 'pending' || snapshot.state === 'running')
    );
  }

  private async handleExtensionMessage(
    method: string,
    params: Record<string, unknown>
  ): Promise<void> {
    const logicalMethod = method.startsWith('_') ? method.slice(1) : method;
    if (logicalMethod === this.getAcknowledgedSteerCapability()?.appliedNotificationMethod) {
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
        if (this.lodyCapabilities.subagentEvents?.version !== 1 || !this.acpSessionId) {
          return;
        }
        await this.sessionRuntime.awaitSteerBarrier();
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
        this.options.onUpdateMessage({
          sessionId: childEvent.sessionId,
          update: { sessionUpdate: 'subagent_event', event: childEvent },
        });
        return;
      }
      case 'usage': {
        // Vendor cache facts (Sorbet's `_meta.sorbet.promptCache`) ride the same
        // notification but are not part of the extension contract; extract them
        // here where vendor namespaces are known, not inside the neutral codecs.
        const promptCache = parseSorbetPromptCacheMeta(params);
        if (promptCache) this.latestPromptCacheObservation = promptCache;
        this.options.onUsageUpdate?.(event.update, event.accountingId);
        return;
      }
      case 'promptSuggestion':
        if (
          this.lodyCapabilities.promptSuggestions?.version === 1 &&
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
          event.event.scope.sessionId === this.acpSessionId
        ) {
          await this.sessionRuntime.ingestEvents([event.event]);
          this.syncNativeWorkNotification();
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
    try {
      if (!waiter.applied) {
        waiter.applied = true;
        await this.sessionRuntime.withSteerBarrier(async () => {
          waiter.resolve({ release: waiter.release });
          await waiter.released;
        });
      } else {
        await waiter.released;
      }
    } finally {
      if (this.steerApplicationWaiters.get(parsed.steerId) === waiter) {
        this.steerApplicationWaiters.delete(parsed.steerId);
      }
    }
  }

  /** The live process, rather than its provider identity, advertised title ownership. */
  supportsSessionTitleGeneration(): boolean {
    return this.lodyCapabilities.sessionTitle?.version === 1;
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

  private isCurrentAcpSession(acpSessionId: string): boolean {
    return this.acpSessionId !== null && acpSessionId === this.acpSessionId;
  }

  private applySessionResponseState(
    sessionResponse: acp.NewSessionResponse,
    options?: { readonly preserveExistingConfigOptions?: boolean }
  ): void {
    const initialCommands = readSessionAvailableCommands(sessionResponse);
    this.availableCommands = initialCommands ?? this.availableCommands;
    if (initialCommands !== undefined) {
      void this.sessionRuntime
        .ingestEvents([
          {
            kind: 'commands_updated',
            scope: rootSessionScope(asAgentWireSessionId(sessionResponse.sessionId)),
            commands: initialCommands.map(({ name, description, kind, inputHint }) => ({
              kind: kind === 'skill' ? ('skill' as const) : ('command' as const),
              name,
              description: description ?? '',
              ...(inputHint ? { inputHint } : {}),
            })),
          },
        ])
        .catch(() => {});
    }
    this.currentModel = undefined;
    this.latestCapacityObservation = undefined;
    this.latestContextObservation = undefined;
    if (
      sessionResponse.configOptions !== undefined ||
      options?.preserveExistingConfigOptions !== true
    ) {
      this.applyConfigOptionsState(
        sessionResponse.configOptions ?? [],
        sessionResponse.configOptions !== undefined
      );
    }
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

    this.syncCurrentModelAndNotify();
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
    this.syncCurrentModelAndNotify();
  }

  private syncCurrentModelAndNotify(): void {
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

  private buildSessionEstablishSetup(
    cwd: string,
    mcpServers: readonly DomainMcpServerConfig[],
    protocolVersion: AgentProtocolVersion
  ): Omit<Parameters<AgentSessionPorts['createSession']>[0], 'signal'> {
    const { modelId, initialConfigValues } = this.buildInitialConfigValues(protocolVersion);
    return {
      cwd,
      mcpServers,
      initialConfigValues,
      modelId,
      worktreeProject: this.worktreeProject,
      ...(this.additionalDirectories.length > 0
        ? { additionalDirectories: this.additionalDirectories }
        : {}),
      ...(this.options.systemPrompt !== undefined
        ? {
            systemPrompt: {
              mode: 'append' as const,
              content: this.options.systemPrompt,
            },
          }
        : {}),
    };
  }

  private async runBoundedWithInitialConfigFallback<TResult>(args: {
    readonly setup: Omit<Parameters<AgentSessionPorts['createSession']>[0], 'signal'>;
    readonly operationName: string;
    readonly timeoutMs: number;
    readonly startupAbort?: Promise<never>;
    readonly call: (setup: Parameters<AgentSessionPorts['createSession']>[0]) => Promise<TResult>;
  }): Promise<TResult> {
    const run = async (signal: AbortSignal): Promise<TResult> => {
      try {
        return await args.call({ ...args.setup, signal });
      } catch (error) {
        const hasInitialConfig =
          Boolean(args.setup.modelId) ||
          Object.keys(args.setup.initialConfigValues ?? {}).length > 0;
        if (!hasInitialConfig || signal.aborted || !isAcpInitialSessionConfigRejection(error)) {
          throw error;
        }
        this.logger.debug(
          `[${this.options.sessionId}] ${args.operationName} rejected initial session config (modelId=${
            args.setup.modelId ?? 'none'
          }); retrying without initial model/config: ${formatErrorMessage(error)}`
        );
        return await args.call({
          ...args.setup,
          modelId: undefined,
          initialConfigValues: {},
          signal,
        });
      }
    };
    return await this.sessionRuntime.runBounded(
      (signal) => withAbort(run(signal), args.startupAbort),
      args.operationName,
      Math.max(0, args.timeoutMs)
    );
  }

  private async runBoundedEstablish<T>(
    args: (
      | {
          readonly setup: Omit<Parameters<AgentSessionPorts['createSession']>[0], 'signal'>;
          readonly call: (setup: Parameters<AgentSessionPorts['createSession']>[0]) => Promise<T>;
        }
      | {
          readonly thunk: (signal: AbortSignal) => Promise<T>;
        }
    ) & {
      readonly operationName: string;
      readonly timeoutMs: number;
      readonly startupAbort?: Promise<never>;
      readonly startupAnalyticsProps: StartupAnalyticsProps;
      readonly sessionPath: AcpSessionPath;
      readonly timedOutOperation:
        | 'new_session'
        | 'load_session'
        | 'resume_session'
        | 'fork_session';
      readonly errorPrefix?: string;
    }
  ): Promise<T> {
    try {
      return 'thunk' in args
        ? await this.sessionRuntime.runBounded(
            (signal) => withAbort(args.thunk(signal), args.startupAbort),
            args.operationName,
            Math.max(0, args.timeoutMs)
          )
        : await this.runBoundedWithInitialConfigFallback({
            setup: args.setup,
            operationName: args.operationName,
            timeoutMs: args.timeoutMs,
            startupAbort: args.startupAbort,
            call: args.call,
          });
    } catch (error) {
      if (isAcpAuthenticationRequired(error)) {
        this.authenticationRequired = true;
        throw new AcpAuthenticationRequiredError(this.getAuthMethods(), { cause: error });
      }
      const reason = classifyAcpProtocolReason(error);
      captureAcpSessionEstablishFailed({
        ...args.startupAnalyticsProps,
        sessionPath: args.sessionPath,
        reason,
      });
      if (reason === 'timeout') {
        captureAcpStartupTimeout({
          ...args.startupAnalyticsProps,
          timedOutOperation: args.timedOutOperation,
        });
      }
      if (args.errorPrefix) {
        throw new Error(`${args.errorPrefix} ${formatErrorMessage(error)}`, { cause: error });
      }
      throw error;
    }
  }

  private parseLegacyCodexBracketedModelId(
    rawModelId: string
  ): { readonly modelId: string; readonly effort: string } | null {
    if (
      this.options.agentConfig?.cliType !== 'builtin' ||
      this.options.agentConfig.agentType !== 'codex'
    ) {
      return null;
    }
    const match = /^([^\[]+)\[([^\]]+)\]$/.exec(rawModelId);
    const base = match?.[1]?.trim();
    const effort = match?.[2]?.trim();
    return base && effort ? { modelId: base, effort } : null;
  }

  private buildInitialConfigValues(protocolVersion: AgentProtocolVersion): {
    readonly modelId?: string;
    readonly initialConfigValues: Readonly<Record<string, string | boolean>>;
  } {
    const rawModelId = (this.currentModel?.modelId ?? this.options.modelId)?.trim() || undefined;
    if (protocolVersion !== 2) {
      return { modelId: rawModelId, initialConfigValues: { ...this.configOptionValues } };
    }

    const parsedLegacyCodex = rawModelId ? this.parseLegacyCodexBracketedModelId(rawModelId) : null;
    const rawConfigModel =
      typeof this.configOptionValues.model === 'string'
        ? this.configOptionValues.model.trim() || undefined
        : undefined;
    const parsedConfigCodex = rawConfigModel
      ? this.parseLegacyCodexBracketedModelId(rawConfigModel)
      : null;
    const effectiveModel =
      parsedConfigCodex?.modelId ?? rawConfigModel ?? parsedLegacyCodex?.modelId ?? rawModelId;
    const derivedEffort = parsedConfigCodex?.effort ?? parsedLegacyCodex?.effort;

    // ACP v2 adapters apply initial `configOptions` sequentially, and changing
    // `mode` or `model` can reset or revalidate model-dependent options such as
    // `reasoning_effort`, `effort`, and `fast-mode`. Emit `mode` and `model` first.
    const ordered: Record<string, string | boolean> = {};
    if (this.configOptionValues.mode !== undefined) {
      ordered.mode = this.configOptionValues.mode;
    }
    if (effectiveModel !== undefined) {
      ordered.model = effectiveModel;
    }
    for (const [key, value] of Object.entries(this.configOptionValues)) {
      if (key === 'mode' || key === 'model') continue;
      if (typeof value === 'string' && !value.trim()) continue;
      ordered[key] = value;
    }
    if (derivedEffort !== undefined && ordered.reasoning_effort === undefined) {
      ordered.reasoning_effort = derivedEffort;
    }
    return { modelId: rawModelId, initialConfigValues: ordered };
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
    this.disposeActiveTransport();
    const startupBaseSeq = this.commitConfigAuthority();
    this.availableCommands = undefined;
    this.antigravitySessionCwd = null;
    this.antigravityPlanTracker.clear();
    this.notifiedNativeWork = null;
    this.markSubagentsDisconnected();
    this.subagentSnapshots.clear();
    await this.sessionRuntime.resetSessionStartup();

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

    const startupAnalyticsProps: StartupAnalyticsProps = {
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
      clientInfo: { name: 'lody', title: 'Lody', version: '1' },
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
        (signal) =>
          withAbort(
            negotiateWireDriverOnStream({
              target: stream,
              signal,
              v2InitRequest,
              v1InitRequest,
              v2Callbacks: {
                recordInboundUpdate: this.recordInboundUpdate,
                sessionUpdate: (params, receivedSeq) => this.v2SessionUpdate(params, receivedSeq),
                requestPermission: (params, sig) => this.v2RequestPermission(params, sig),
                createElicitation: (params, sig) => this.v2CreateElicitation(params, sig),
                onExtensionRequest: (method, params) => this.extMethod(method, params),
                onExtensionNotification: (method, params) => this.extNotification!(method, params),
              },
              v1Callbacks: {
                recordInboundUpdate: this.recordInboundUpdate,
                sessionUpdate: (params, receivedSeq) => this.sessionUpdate(params, receivedSeq),
                requestPermission: (params) => this.requestPermission(params),
                createElicitation: (params, sig) => this.unstable_createElicitation(params, sig),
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
    const closeListener = () => {
      if (
        this.transport.kind !== 'disconnected' &&
        this.transport.connection === activeConnection
      ) {
        this.markSubagentsDisconnected();
        void this.sessionRuntime
          .abortActiveTurns(new Error('ACP connection closed during active turn'))
          .catch(() => {});
      }
    };
    activeConnection.signal?.addEventListener('abort', closeListener, { once: true });

    const initDurationMs = performance.now() - initStart;
    this.options.onStartupStage?.({ type: 'initialize_end', durationMs: initDurationMs });
    this.logger.debug(
      `[${this.options.sessionId}] ACP initialize finished in ${Math.round(initDurationMs)}ms (protocolVersion=${handshake.protocolVersion})`
    );

    if (handshake.protocolVersion === 2) {
      const { connection: v2Conn, initResponse } = handshake;
      const sessionCaps = initResponse.capabilities?.session;
      const extensionMeta = initResponse.capabilities?._meta as
        | Record<string, unknown>
        | null
        | undefined;
      const lodyCapabilities = parseLodyExtensionCapabilities(extensionMeta);
      const v2Steering = parseLodySteeringCapability(extensionMeta);
      const capabilities = mapV2NegotiatedCapabilities({
        initResponse,
        lodyCapabilities,
      });
      const ports = assembleV2SessionPorts({
        connection: v2Conn,
        capabilities,
        lodyCapabilities,
        supportsSystemPrompt: sessionCaps?.systemPrompt != null,
      });
      this.transport = {
        kind: 'v2',
        connection: v2Conn,
        ports,
        capabilities,
        lodyCapabilities,
        agentInfo: initResponse.info,
        authMethods: toLegacyAuthMethods(initResponse.authMethods) as acp.AuthMethod[],
        supportsHttpMcp: sessionCaps?.mcp?.http != null,
        supportsResume: sessionCaps != null,
        supportsClose: sessionCaps != null,
        supportsDelete: sessionCaps?.delete != null,
        supportsFork: sessionCaps?.fork != null,
        supportsForkAtTurn: sessionCaps?.fork != null || lodyCapabilities.forkAtTurn?.version === 1,
        supportsAdditionalDirectories: sessionCaps?.additionalDirectories != null,
        acknowledgedSteer: {
          transport: 'prompt',
          appliedNotificationMethod: '',
          upstreamTurn: 'same',
          // Standard ACP v2 steering injects into the active turn without guaranteeing
          // that mid-turn `set_config_option` switches the running turn's model/config.
          // Fail closed (`active`) unless the adapter explicitly advertises `apply`.
          configPolicy: v2Steering?.configPolicy ?? 'active',
        },
        mcpBridgeRegistration: null,
        closeListener,
      };
    } else {
      const { connection: v1Conn, initResponse } = handshake;
      const extensionMeta = initResponse.agentCapabilities?._meta as
        | Record<string, unknown>
        | null
        | undefined;
      const lodyCapabilities = parseLodyExtensionCapabilities(extensionMeta);
      const acknowledgedSteer = parseAcknowledgedSteerCapability(extensionMeta);
      const capabilities = upliftV1NegotiatedCapabilities({
        initResponse,
        lodyCapabilities,
        hasAcknowledgedSteer: acknowledgedSteer !== null,
      });
      const ports = assembleV1SessionPorts({
        connection: v1Conn,
        capabilities,
        lodyCapabilities,
        clientIdentifier: grokClientIdentifier,
        supportsSystemPrompt: readSystemPromptCapability(
          initResponse.agentCapabilities?.sessionCapabilities
        ),
      });
      this.transport = {
        kind: 'v1',
        connection: v1Conn,
        ports,
        capabilities,
        lodyCapabilities,
        agentInfo: initResponse.agentInfo ?? undefined,
        authMethods: [...(initResponse.authMethods ?? [])],
        supportsHttpMcp: initResponse.agentCapabilities?.mcpCapabilities?.http === true,
        supportsLoadSession: Boolean(initResponse.agentCapabilities?.loadSession),
        supportsResume: Boolean(initResponse.agentCapabilities?.sessionCapabilities?.resume),
        supportsClose: Boolean(initResponse.agentCapabilities?.sessionCapabilities?.close),
        supportsDelete: Boolean(initResponse.agentCapabilities?.sessionCapabilities?.delete),
        supportsFork: Boolean(initResponse.agentCapabilities?.sessionCapabilities?.fork),
        supportsForkAtTurn: lodyCapabilities.forkAtTurn?.version === 1,
        supportsAdditionalDirectories:
          initResponse.agentCapabilities?.sessionCapabilities?.additionalDirectories != null,
        acknowledgedSteer,
        closeListener,
      };
    }

    this.systemPromptSupported =
      handshake.protocolVersion === 2
        ? handshake.initResponse.capabilities?.session?.systemPrompt != null
        : readSystemPromptCapability(handshake.initResponse.agentCapabilities?.sessionCapabilities);

    const transport = this.transport;
    if (this.options.agentConfig?.agentType === 'sorbet' && transport.agentInfo) {
      this.logger.info(
        `[AgentClient] Sorbet ACP service initialized: ${transport.agentInfo.name}@${transport.agentInfo.version ?? 'unknown'}`
      );
    }

    if (
      transport.lodyCapabilities.worktreeProject?.version === 1 &&
      this.options.resolveWorktreeProject
    ) {
      this.worktreeProject = await withAbort(this.options.resolveWorktreeProject(), startupAbort);
    }
    if (this.options.resolveAdditionalDirectories) {
      this.additionalDirectories = await withAbort(
        this.options.resolveAdditionalDirectories(transport.supportsAdditionalDirectories),
        startupAbort
      );
    }
    if (this.options.systemPrompt !== undefined && !this.systemPromptSupported) {
      captureAcpSessionEstablishFailed({
        ...startupAnalyticsProps,
        sessionPath: forkSessionId ? 'fork' : resumeSessionId ? 'resume' : 'new',
        reason: 'protocol_error',
      });
      throw new Error(
        '[ACP_SYSTEM_PROMPT_UNSUPPORTED] This agent does not accept a system prompt, so it cannot run a Bot conversation. Choose an agent that supports system prompts.'
      );
    }

    const newSessionStart = performance.now();
    this.options.onStartupStage?.({ type: 'new_session_start' });

    // agy compares edit targets by realpath against the raw cwd, so a symlinked workdir
    // (macOS /tmp, /var/folders) makes in-workspace edits look out of bounds.
    const acpSessionCwd = this.isAntigravityServer()
      ? await fs.realpath(workdir).catch(() => workdir)
      : workdir;
    this.antigravitySessionCwd = acpSessionCwd;

    if (
      this.options.probeOptionsOnly &&
      !resumeSessionId &&
      !forkSessionId &&
      transport.ports.queryOptions
    ) {
      const queryOptions = transport.ports.queryOptions;
      const optionsRes = await this.runBoundedEstablish({
        thunk: (signal) => queryOptions({ cwd: acpSessionCwd, signal }),
        operationName: 'connection.getSessionOptions',
        timeoutMs: timeoutOptions.newSessionTimeoutMs ?? DEFAULT_ACP_NEW_SESSION_TIMEOUT_MS,
        startupAbort,
        startupAnalyticsProps,
        sessionPath: 'new',
        timedOutOperation: 'new_session',
      });

      this.authenticationRequired = false;
      const probeDurationMs = performance.now() - newSessionStart;
      this.options.onStartupStage?.({ type: 'new_session_end', durationMs: probeDurationMs });

      const probeCommands = toCommandSummaries(optionsRes.availableCommands);
      this.availableCommands = probeCommands;
      const probeScope = rootSessionScope(asAgentWireSessionId('__options_probe__'));
      await this.sessionRuntime.ingestEvents([
        {
          kind: 'config_options_updated',
          scope: probeScope,
          configOptions: optionsRes.configOptions,
        },
        ...(optionsRes.availableCommands
          ? [
              {
                kind: 'commands_updated' as const,
                scope: probeScope,
                commands: optionsRes.availableCommands,
              },
            ]
          : []),
      ]);

      const probeSynthesized: acp.NewSessionResponse = {
        sessionId: '' as acp.SessionId,
        configOptions: domainConfigOptionsToLegacy(
          optionsRes.configOptions
        ) as unknown as acp.SessionConfigOption[],
        ...(probeCommands !== undefined
          ? ({ availableCommands: probeCommands } as Record<string, unknown>)
          : {}),
        ...(optionsRes.rawMeta ? { _meta: optionsRes.rawMeta } : {}),
      };
      this.commitConfigAuthority();
      this.applySessionResponseState(probeSynthesized);
      this.acpSessionId = null;
      this.sessionWorkdir = workdir;
      return probeSynthesized;
    }

    if (transport.kind === 'v2') {
      const resolveEndpoint = this.options.mcpHttpEndpointOverride ?? getLodyMcpHttpEndpoint;
      if (
        !transport.supportsHttpMcp &&
        transport.capabilities.mcpTransports.acpChannel &&
        this.options.workspaceId &&
        this.options.machineId &&
        resolveEndpoint() !== null
      ) {
        const workspaceId = this.options.workspaceId;
        const machineId = this.options.machineId;
        transport.mcpBridgeRegistration = registerOutOfProcessLodyMcpOverAcp(transport.connection, {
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
    }

    const { servers: rawMcpServers, mount: mcpMount } = await this.buildMcpServers(
      workdir,
      externalMcpLoad
    );
    if (mcpMount) this.options.onExternalMcpServersMounted?.(mcpMount);
    const domainMcpServers = this.convertAcpMcpServersToDomain(rawMcpServers);

    const canLoadSession = transport.kind === 'v1' && transport.supportsLoadSession;
    const canResumeSession = transport.supportsResume;
    const shouldResume = Boolean(
      resumeSessionId &&
      canResumeSession &&
      (transport.kind === 'v2' ||
        prefersV1ResumeOverLoad(this.options.agentConfig) ||
        !canLoadSession)
    );
    const shouldLoad = Boolean(resumeSessionId && canLoadSession && !shouldResume);
    const sessionPath: AcpSessionPath = forkSessionId
      ? 'fork'
      : shouldLoad
        ? 'load'
        : shouldResume
          ? 'resume'
          : 'new';

    if (forkSessionId && (!transport.supportsFork || !transport.ports.forkSession)) {
      const reason = 'agent_did_not_advertise_session_fork';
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
    if (forkSessionId && forkSessionTurnId && !transport.supportsForkAtTurn) {
      throw new Error('[ACP_FORK_AT_TURN_UNSUPPORTED] agent_did_not_advertise_lody_forkAtTurn');
    }
    if (
      resumeSessionId &&
      (!transport.ports.resumeSession || (!canLoadSession && !canResumeSession))
    ) {
      const reason = 'agent_did_not_advertise_resume_or_loadSession';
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

    const sharedSetup = this.buildSessionEstablishSetup(
      acpSessionCwd,
      domainMcpServers,
      transport.capabilities.protocolVersion
    );

    let established: EstablishedAgentSession;
    if (forkSessionId) {
      const forkSession = transport.ports.forkSession!;
      const cursorId =
        transport.kind === 'v2' && forkSessionTurnId
          ? await this.sessionRuntime.resolveForkCursorId(
              asAgentWireSessionId(forkSessionId),
              forkSessionTurnId
            )
          : undefined;
      established = await this.runBoundedEstablish({
        setup: sharedSetup,
        call: (setup) =>
          forkSession({
            ...setup,
            sourceSessionId: asAgentWireSessionId(forkSessionId),
            ...(cursorId ? { cursorId } : {}),
            ...(forkSessionTurnId ? { forkAtTurnId: forkSessionTurnId } : {}),
          }),
        operationName: 'connection.forkSession',
        timeoutMs: timeoutOptions.newSessionTimeoutMs ?? 120_000,
        startupAbort,
        startupAnalyticsProps,
        sessionPath: 'fork',
        timedOutOperation: 'fork_session',
        errorPrefix: '[ACP_FORK_FAILED]',
      });
    } else if (resumeSessionId) {
      const resumeSession = transport.ports.resumeSession!;
      established = await this.runBoundedEstablish({
        setup: sharedSetup,
        call: (setup) =>
          resumeSession({
            ...setup,
            sessionId: asAgentWireSessionId(resumeSessionId),
            mode: shouldLoad ? 'replay_from_start' : 'reattach',
          }),
        operationName: shouldLoad ? 'connection.loadSession' : 'connection.resumeSession',
        timeoutMs: shouldLoad
          ? (timeoutOptions.loadSessionTimeoutMs ?? timeoutOptions.newSessionTimeoutMs ?? 120_000)
          : (timeoutOptions.resumeSessionTimeoutMs ??
            timeoutOptions.newSessionTimeoutMs ??
            120_000),
        startupAbort,
        startupAnalyticsProps,
        sessionPath: shouldLoad ? 'load' : 'resume',
        timedOutOperation: shouldLoad ? 'load_session' : 'resume_session',
        errorPrefix: shouldLoad ? '[ACP_RESUME_FAILED] loadSession:' : '[ACP_RESUME_FAILED]',
      });
    } else {
      established = await this.runBoundedEstablish({
        setup: sharedSetup,
        call: (setup) => transport.ports.createSession(setup),
        operationName: 'connection.newSession',
        timeoutMs: timeoutOptions.newSessionTimeoutMs ?? DEFAULT_ACP_NEW_SESSION_TIMEOUT_MS,
        startupAbort,
        startupAnalyticsProps,
        sessionPath: 'new',
        timedOutOperation: 'new_session',
      });
    }

    this.authenticationRequired = false;
    const newSessionDurationMs = performance.now() - newSessionStart;
    this.options.onStartupStage?.({ type: 'new_session_end', durationMs: newSessionDurationMs });

    const sessionResponse = establishedSessionToLegacyResponse(established);
    this.logger.debug(
      `[${this.options.sessionId}] ACP session start finished in ${Math.round(
        newSessionDurationMs
      )}ms (acpSessionId=${sessionResponse.sessionId} resumed=${
        resumeSessionId && sessionResponse.sessionId === resumeSessionId ? 'yes' : 'no'
      })`
    );
    this.logger.debug(`ACP Session started: ${summarizeNewSessionResponse(sessionResponse)}`);
    this.logger.trace('ACP Session started (full response):', sessionResponse);

    this.sessionRuntime.setActiveWireSessionSync(established.sessionId);
    const startupConfigOptions = established.configOptions;
    if (startupConfigOptions !== undefined) {
      this.commitConfigAuthority();
    }
    this.applySessionResponseState(sessionResponse, {
      preserveExistingConfigOptions:
        startupConfigOptions === undefined && this.configVersionSeq > startupBaseSeq,
    });
    const startupEvents = [
      ...(startupConfigOptions !== undefined
        ? [
            {
              kind: 'config_options_updated' as const,
              scope: rootSessionScope(established.sessionId),
              configOptions: startupConfigOptions,
            },
          ]
        : []),
      ...(established.availableCommands !== undefined
        ? [
            {
              kind: 'commands_updated' as const,
              scope: rootSessionScope(established.sessionId),
              commands: established.availableCommands,
            },
          ]
        : []),
    ];
    if (startupEvents.length > 0) {
      await this.sessionRuntime.ingestEvents(startupEvents);
    }

    this.acpSessionId = established.sessionId;
    this.notifiedNativeWork = this.getNativeWork();
    this.devinSubagentTaskIds.clear();
    this.sessionWorkdir = workdir;
    return sessionResponse;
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
    const transport = this.transport;
    const workdir = this.sessionWorkdir;
    const sourceSessionId = this.acpSessionId;
    if (transport.kind === 'disconnected' || !workdir || !sourceSessionId) {
      throw new Error('[ACP_SESSION_UNAVAILABLE] Current ACP session is not ready');
    }

    const acpSessionCwd = this.antigravitySessionCwd ?? workdir;
    const { servers: rawMcpServers, mount } = await this.buildMcpServers(
      workdir,
      this.options.loadExternalMcpServers?.()
    );
    const domainMcpServers = this.convertAcpMcpServersToDomain(rawMcpServers);
    const sharedSetup = this.buildSessionEstablishSetup(
      acpSessionCwd,
      domainMcpServers,
      transport.capabilities.protocolVersion
    );

    const prepared = (established: EstablishedAgentSession): acp.NewSessionResponse => {
      const response = establishedSessionToLegacyResponse(established);
      if (mount) this.preparedMcpMounts.set(response, mount);
      return response;
    };

    if (!forkSessionTurnId) {
      try {
        return prepared(
          await this.runBoundedWithInitialConfigFallback({
            setup: sharedSetup,
            operationName: 'connection.newSession.editAndResend',
            timeoutMs,
            call: (setup) => transport.ports.createSession(setup),
          })
        );
      } catch (error) {
        throw new Error(`[ACP_SESSION_PREPARE_FAILED] ${formatErrorMessage(error)}`, {
          cause: error,
        });
      }
    }

    const forkSession = transport.ports.forkSession;
    if (!transport.supportsFork || !forkSession) {
      throw new Error('[ACP_FORK_AT_TURN_UNSUPPORTED] Provider cannot fork at this turn');
    }
    const cursorId =
      transport.kind === 'v2'
        ? await this.sessionRuntime.resolveForkCursorId(
            asAgentWireSessionId(sourceSessionId),
            forkSessionTurnId
          )
        : undefined;
    if (
      (transport.kind === 'v2' && !cursorId && !transport.lodyCapabilities.forkAtTurn) ||
      (transport.kind === 'v1' && !transport.supportsForkAtTurn)
    ) {
      throw new Error('[ACP_FORK_AT_TURN_UNSUPPORTED] Provider cannot fork at this turn');
    }

    try {
      return prepared(
        await this.runBoundedWithInitialConfigFallback({
          setup: sharedSetup,
          operationName: 'connection.forkSession.editAndResend',
          timeoutMs,
          call: (setup) =>
            forkSession({
              ...setup,
              sourceSessionId: asAgentWireSessionId(sourceSessionId),
              ...(cursorId ? { cursorId } : {}),
              forkAtTurnId: forkSessionTurnId,
            }),
        })
      );
    } catch (error) {
      throw new Error(`[ACP_FORK_FAILED] ${formatErrorMessage(error)}`, { cause: error });
    }
  }

  adoptPreparedSession(sessionResponse: acp.NewSessionResponse): void {
    this.availableCommands = undefined;
    this.inFlightConfigSeqs.clear();
    this.sessionRuntime.setActiveWireSessionSync(asAgentWireSessionId(sessionResponse.sessionId));
    this.commitConfigAuthority();
    this.applySessionResponseState(sessionResponse, {
      preserveExistingConfigOptions:
        sessionResponse.configOptions === undefined && this.configOptions.length > 0,
    });
    this.acpSessionId = sessionResponse.sessionId;
    const mount = this.preparedMcpMounts.get(sessionResponse);
    if (mount) this.options.onExternalMcpServersMounted?.(mount);
    this.devinSubagentTaskIds.clear();
    this.antigravityPlanTracker.clear();
    this.authenticationRequired = false;
    this.logger.debug(
      `[${this.options.sessionId}] Adopted replacement ACP session: ${sessionResponse.sessionId}`
    );
    this.syncNativeWorkNotification();
  }

  supportsSessionFork(): boolean {
    return this.transport.kind !== 'disconnected' && this.transport.supportsFork;
  }

  /** The agent advertised standard ACP `sessionCapabilities.systemPrompt` in `initialize`. */
  supportsSystemPrompt(): boolean {
    return this.systemPromptSupported;
  }

  supportsActiveTurnFork(): boolean {
    return (
      this.transport.kind !== 'disconnected' &&
      this.transport.supportsFork &&
      this.transport.supportsForkAtTurn
    );
  }

  steerPrompt(
    sessionId: ACPSessionId,
    prompt: acp.ContentBlock[],
    options?: { signal?: AbortSignal }
  ): SteerPromptRun {
    if (this.transport.kind === 'v2') {
      return this.steerPromptV2(this.transport, sessionId, prompt, options);
    }
    const capability = this.getAcknowledgedSteerCapability();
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
    if (capability.transport === 'request') {
      const activePrompt = this.activePromptCompletion;
      if (!activePrompt || activePrompt.sessionId !== sessionId) {
        this.steerApplicationWaiters.delete(steerId);
        waiter.release();
        const err = new AgentSteerNotDeliveredError(
          `No active ACP turn to steer for session ${sessionId}`
        );
        return {
          completion: Promise.resolve(undefined),
          outcome: Promise.resolve({ outcome: 'not-applied', error: err }),
        };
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
      if (this.transport.kind === 'disconnected') {
        throw new Error('ACP connection is not available');
      }
      if (signal?.aborted) {
        throw new Error('Agent steer aborted');
      }
      request = this.transport.connection.request<
        unknown,
        {
          sessionId: string;
          prompt: acp.ContentBlock[];
          steerId: string;
        }
      >(method, { sessionId, prompt: healWireImageBlocks(prompt), steerId });
      this.trackPendingExecution(request);
    } catch (error) {
      // Nothing was written to the agent, so the prompt is provably still ours.
      throw new AgentSteerNotDeliveredError(
        `Could not submit acknowledged steer ${steerId}: ${formatErrorMessage(error)}`,
        error
      );
    }
    const response = await raceWithAbortSignal(request, signal, () =>
      Promise.reject(new Error('Agent steer aborted'))
    ).catch((error: unknown) => {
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
    const outcome =
      response && typeof response === 'object'
        ? (response as { outcome?: unknown }).outcome
        : undefined;
    if (outcome !== 'injected' && outcome !== 'failed') {
      throw new Error(`Agent returned an invalid acknowledged steer response for ${method}`);
    }
    if (outcome === 'failed') {
      throw new AgentSteerNotDeliveredError(
        `Agent reported that acknowledged steer ${steerId} was not applied`
      );
    }
  }

  private steerPromptV2(
    transport: Extract<ActiveTransport, { kind: 'v2' }>,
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

    const wireSessionId = asAgentWireSessionId(sessionId);
    const submitPromise = this.sessionRuntime.runUserMessageSubmission(
      wireSessionId,
      () =>
        transport.ports.submitPrompt({
          sessionId: wireSessionId,
          content: domainBlocks,
          idempotencyKey: steerId,
          deliveryIntent: 'steer',
          signal: options?.signal,
        }),
      options?.signal
    );
    this.trackPendingExecution(submitPromise);

    const outcome: Promise<SteerOutcomeResult> = submitPromise.then(
      (verdict): SteerOutcomeResult => {
        if (verdict.status === 'inserted') {
          void this.sessionRuntime.withSteerBarrier(() => releasedPromise).catch(() => {});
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
    return this.transport.kind === 'v2' || this.lodyCapabilities.sessionActivity?.version === 1;
  }

  private isAntigravityServer(): boolean {
    const agentInfo = this.transport.kind === 'disconnected' ? undefined : this.transport.agentInfo;
    return isAntigravityServer({
      agentConfig: this.options.agentConfig,
      agentInfo: agentInfo ? { name: agentInfo.name } : undefined,
    });
  }

  private syncNativeWorkNotification(): void {
    const current = this.getNativeWork();
    if (current === this.notifiedNativeWork) return;
    this.notifiedNativeWork = current;
    this.options.onNativeWorkChanged?.(current);
  }

  /**
   * What the agent does that no Lody turn accounts for, from the Core
   * `sessionActivity` level or V2 `state_update`: `running` while it works by
   * itself, waits on a permission request, or runs a detached background
   * subagent; else `background` while auxiliary background terminals/tasks
   * (such as a dev server or monitor) remain live so GC can spare the process
   * without marking the conversation as running. Null when idle or unreported.
   */
  getNativeWork(): NativeAgentWork {
    if (this.transport.kind === 'disconnected' || this.acpSessionId === null) return null;
    return deriveNativeWork(
      this.sessionRuntime.getActivitySnapshotSync(),
      this.sessionRuntime.getChildActivitySnapshotsSync()
    );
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
      /** Receives the authoritative ACP v2 submission receipt (`inserted` / `rejected_before_insert` / `transport_ambiguous`) as soon as `session/prompt` settles. */
      onSubmissionOutcome?: (outcome: SubmissionOutcome) => void;
    }
  ): Promise<acp.PromptResponse | undefined> {
    const goalPrompt = options?.goalControl
      ? this.buildGoalControlPrompt(prompt, options.goalControl)
      : null;
    const effectiveBlocks = goalPrompt ? goalPrompt.prompt : prompt;
    const promptMeta = goalPrompt?._meta ?? options?._meta;
    const isV2 = this.transport.kind === 'v2';
    const span = startTraceSpan(
      this.logger,
      isV2 ? 'agent_client.prompt_v2' : 'agent_client.prompt',
      {
        sessionId: this.options.sessionId,
        acpSessionId: sessionId,
        promptBlocks: effectiveBlocks.length,
        ...(options?.goalControl ? { goalAction: options.goalControl.action } : {}),
      }
    );

    try {
      this.ensureSessionMatch(sessionId);
      const transport = this.transport;
      if (transport.kind === 'disconnected') {
        span.end({ outcome: 'undefined-promise' });
        return undefined;
      }
      const abortSignal = options?.signal;
      if (abortSignal?.aborted) {
        throw new Error('Agent prompt aborted');
      }

      if (transport.kind === 'v2') {
        const domainBlocks = this.expandLeadingSlashSkillBlocks(
          effectiveBlocks.map(upliftV1ContentBlock)
        );
        const idempotencyKey = randomUUID();
        const wireSessionId = asAgentWireSessionId(sessionId);

        let abortCancelListener: (() => void) | undefined;
        if (abortSignal) {
          abortCancelListener = () => {
            void this.cancel(sessionId).catch(() => {});
          };
          abortSignal.addEventListener('abort', abortCancelListener, { once: true });
        }

        const runTurn = async (): Promise<acp.PromptResponse> => {
          try {
            const idleSnapshot = await this.sessionRuntime.runForegroundTurn({
              scope: rootSessionScope(wireSessionId),
              signal: abortSignal,
              submit: (signal) => {
                const submitPromise = transport.ports.submitPrompt({
                  sessionId: wireSessionId,
                  content: domainBlocks,
                  idempotencyKey,
                  deliveryIntent: 'prompt',
                  ...(promptMeta ? { meta: promptMeta } : {}),
                  signal,
                });
                this.trackPendingExecution(submitPromise);
                return submitPromise;
              },
              onOutcome: (outcome) => {
                options?.onSubmissionOutcome?.(outcome);
              },
            });
            if (idleSnapshot.stopReason === 'error') {
              const errMessage = idleSnapshot.error?.message ?? 'ACP V2 turn ended with error';
              throw Object.assign(new Error(errMessage), {
                ...(idleSnapshot.error?.code !== undefined
                  ? { code: idleSnapshot.error.code }
                  : {}),
                ...(idleSnapshot.error?.data !== undefined
                  ? { data: idleSnapshot.error.data }
                  : {}),
              });
            }
            const stopReason = (idleSnapshot.stopReason ?? 'end_turn') as acp.StopReason;
            return { stopReason };
          } catch (error) {
            if (abortSignal?.aborted) {
              throw new Error('Agent prompt aborted');
            }
            if (error instanceof AgentPromptRejectedBeforeInsertError && error.isAuthRequired) {
              this.authenticationRequired = true;
              throw new AcpAuthenticationRequiredError(this.getAuthMethods(), { cause: error });
            }
            throw error;
          }
        };

        const rawTurnPromise = runTurn();
        this.trackPendingExecution(rawTurnPromise);
        const trackedPromptCompletion: ActivePromptCompletion = {
          sessionId,
          promise: rawTurnPromise,
        };
        this.activePromptCompletion = trackedPromptCompletion;
        try {
          const result = await rawTurnPromise;
          span.end({ outcome: 'returned' });
          return result;
        } finally {
          if (this.activePromptCompletion === trackedPromptCompletion) {
            this.activePromptCompletion = null;
          }
          if (abortSignal && abortCancelListener) {
            abortSignal.removeEventListener('abort', abortCancelListener);
          }
        }
      }

      // V1 prompt path: tracked in both `sessionRuntime.runRawExecution` (shutdown drain)
      // and `pendingPrompts` (synchronous `pendingPromptCompletion` for SessionExecutionService).
      const antigravityModel = this.isAntigravityServer() ? this.currentModel?.modelId : undefined;
      const usageAccountingId = antigravityModel ? `${sessionId}:scope:${randomUUID()}` : undefined;
      const rawPromptPromise = transport.connection.prompt({
        sessionId,
        prompt: healWireImageBlocks(effectiveBlocks),
        ...(promptMeta ? { _meta: promptMeta } : {}),
      });
      if (!rawPromptPromise) {
        this.logger.error(
          `[${this.options.sessionId}] connection.prompt returned undefined - connection may be closed`
        );
        span.end({ outcome: 'undefined-promise' });
        return undefined;
      }

      const trackedPromptPromise = this.sessionRuntime.runRawExecution(
        () => rawPromptPromise,
        'session/prompt'
      );
      this.trackPendingExecution(trackedPromptPromise);

      if (antigravityModel) {
        void rawPromptPromise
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

      const completion = raceWithAbortSignal(trackedPromptPromise, abortSignal, () => {
        this.logger.debug(
          `[${this.options.sessionId}] AgentClient.prompt aborted; sending ACP cancel (acpSessionId=${sessionId})`
        );
        void this.cancel(sessionId).catch((error: unknown) => {
          this.logger.debug(
            `[${this.options.sessionId}] Failed to cancel aborted prompt: ${formatErrorMessage(error)}`
          );
        });
        return Promise.reject(new Error('Agent prompt aborted'));
      });
      const trackedPromptCompletion: ActivePromptCompletion = { sessionId, promise: completion };
      this.activePromptCompletion = trackedPromptCompletion;

      let result: acp.PromptResponse;
      let verificationMessage: string | null = null;
      try {
        result = await completion;
        verificationMessage = trackedPromptCompletion.antigravityVerificationMessage ?? null;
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
      }
      if (verificationMessage) {
        throw new AcpAuthenticationRequiredError(this.getAuthMethods(), {
          message: verificationMessage,
          failureCode: 'antigravity_verification_required',
        });
      }
      span.end({ outcome: 'returned' });
      this.logger.debug(`[${this.options.sessionId}] connection.prompt returned`);
      return result;
    } catch (error) {
      span.fail(error);
      throw error;
    } finally {
      this.flushAssistantDirectiveStream();
      this.codexRetryTracker.completeActive();
    }
  }

  async cancel(sessionId: ACPSessionId) {
    this.ensureSessionMatch(sessionId);
    if (this.transport.kind === 'disconnected') return;
    return await this.transport.ports.cancelSession(asAgentWireSessionId(sessionId));
  }

  async closeSession(sessionId: ACPSessionId, timeoutMs: number = 5000): Promise<boolean> {
    this.ensureSessionMatch(sessionId);

    return await this.closeDetachedSession(sessionId, timeoutMs);
  }

  async closeDetachedSession(sessionId: ACPSessionId, timeoutMs: number = 5000): Promise<boolean> {
    const closeFn =
      this.transport.kind !== 'disconnected' && this.transport.supportsClose
        ? this.transport.ports.closeSession
        : undefined;
    if (!closeFn) {
      this.logger.debug(
        `[${this.options.sessionId}] Skipping ACP session close: agent did not advertise session.close`
      );
      return false;
    }

    this.logger.debug(
      `[${this.options.sessionId}] Closing ACP session (acpSessionId=${sessionId} timeoutMs=${timeoutMs})`
    );
    await this.sessionRuntime.runBounded(
      (signal) => closeFn(asAgentWireSessionId(sessionId), signal),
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
    const deleteFn =
      this.transport.kind !== 'disconnected' && this.transport.supportsDelete
        ? this.transport.ports.deleteSession
        : undefined;
    if (!deleteFn) {
      this.logger.debug(
        `[${this.options.sessionId}] Skipping ACP session delete: agent did not advertise session.delete`
      );
      return false;
    }
    this.logger.debug(
      `[${this.options.sessionId}] Deleting ACP session (acpSessionId=${sessionId} timeoutMs=${timeoutMs})`
    );
    await this.sessionRuntime.runBounded(
      (signal) => deleteFn(asAgentWireSessionId(sessionId), signal),
      'connection.deleteSession',
      timeoutMs,
      Math.min(timeoutMs, 1000)
    );
    return true;
  }

  /**
   * Set a session configuration option via the unified `ports.setConfigOption` API.
   * Returns the updated configOptions array, or undefined on transport exhaustion.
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
    if (this.transport.kind === 'disconnected') return undefined;

    const ports = this.transport.ports;
    const wireSessionId = asAgentWireSessionId(sessionId);
    const outcome = await this.sessionRuntime.runTransportRetry(
      (signal) =>
        this.sessionRuntime.runSlowWarning(
          () =>
            ports
              .setConfigOption(wireSessionId, configId, value, signal)
              .then((configOptions) => ({ configOptions })),
          'connection.setSessionConfigOption'
        ),
      'setSessionConfigOption'
    );
    if (!outcome) return undefined;

    if (outcome.configOptions !== undefined) {
      this.commitConfigAuthority();
      const legacyOptions = domainConfigOptionsToLegacy(
        outcome.configOptions
      ) as unknown as acp.SessionConfigOption[];
      this.applyConfigOptionsState(legacyOptions, true);
      await this.sessionRuntime.ingestEvents([
        {
          kind: 'config_options_updated',
          scope: rootSessionScope(wireSessionId),
          configOptions: outcome.configOptions,
        },
      ]);
      this.logger.debug(
        `[${this.options.sessionId}] ACP session config option set: ${configId}=${value}`
      );
      return legacyOptions;
    }

    this.commitPartialOptionAuthority(configId, value);
    this.retainLegacyConfigOptionValue(configId, value);
    this.logger.debug(
      `[${this.options.sessionId}] ACP session config option set: ${configId}=${value}`
    );
    return this.configOptions;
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
   * ACP v2 removed `session/set_mode` and represents modes exclusively as
   * `category: 'mode'` config options, so this quirk applies only on V1.
   */
  private shouldUseProtocolSetModeRouting(): boolean {
    return this.transport.kind === 'v1' && usesLegacyV1ProtocolSetMode(this.options.agentConfig);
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
      if (this.transport.kind !== 'v1') {
        const applied = await this.setSessionConfigOption(sessionId, modeConfigOption.id, modeId);
        if (!applied) {
          throw new Error(`[ACP_MODE_SWITCH_FAILED] Failed to apply ACP session mode: ${modeId}`);
        }
        this.logger.debug(
          `[${this.options.sessionId}] ACP session mode set via configOption: ${modeId}`
        );
        return;
      }
      let configOptionReturnedUndefined = false;
      try {
        const applied = await this.setSessionConfigOption(sessionId, modeConfigOption.id, modeId);
        if (!applied) {
          configOptionReturnedUndefined = true;
        } else {
          this.logger.debug(
            `[${this.options.sessionId}] ACP session mode set via configOption: ${modeId}`
          );
          return;
        }
      } catch (err) {
        this.logger.debug(
          `[${this.options.sessionId}] setSessionConfigOption failed for mode, falling back to legacy setSessionMode: ${err}`
        );
      }
      if (configOptionReturnedUndefined) {
        throw new Error(`[ACP_MODE_SWITCH_FAILED] Failed to apply ACP session mode: ${modeId}`);
      }
    }

    if (this.transport.kind === 'v2') {
      throw new Error(
        `[ACP_MODE_SWITCH_UNSUPPORTED] Agent did not advertise a mode config option on ACP v2`
      );
    }

    if (this.transport.kind !== 'v1') {
      return;
    }

    this.logger.debug(
      `[${this.options.sessionId}] Calling connection.setSessionMode (modeId=${modeId})`
    );
    const v1Conn = this.transport.connection;
    const switched = await this.sessionRuntime.runTransportRetry(
      () =>
        this.sessionRuntime.runSlowWarning(async () => {
          await v1Conn.setSessionMode({ sessionId, modeId });
          return true;
        }, 'connection.setSessionMode'),
      'setSessionMode'
    );
    if (!switched) {
      throw new Error(`[ACP_MODE_SWITCH_FAILED] Failed to apply ACP session mode: ${modeId}`);
    }
    const legacyModeOption = this.findConfigOptionByCategory('mode');
    this.commitPartialCategoryAuthority('mode', modeId, legacyModeOption?.id);
    if (legacyModeOption) {
      this.retainLegacyConfigOptionValue(legacyModeOption.id, modeId);
    }
    this.logger.debug(`[${this.options.sessionId}] ACP session mode set: ${modeId}`);
  }

  async unstable_setSessionModel(sessionId: ACPSessionId, modelId: string) {
    this.logger.debug(
      `[${this.options.sessionId}] unstable_setSessionModel called (modelId=${modelId})`
    );
    this.ensureSessionMatch(sessionId);

    const modelConfigOption = this.findConfigOptionByCategory('model');
    if (modelConfigOption) {
      const legacyCodex =
        modelConfigOption.type === 'select' &&
        !this.findSelectOptionName(modelConfigOption.options, modelId)
          ? this.parseLegacyCodexBracketedModelId(modelId)
          : null;
      const effectiveModelId =
        legacyCodex &&
        modelConfigOption.type === 'select' &&
        this.findSelectOptionName(modelConfigOption.options, legacyCodex.modelId)
          ? legacyCodex.modelId
          : modelId;
      this.logger.debug(
        `[${this.options.sessionId}] Using setSessionConfigOption for model (configId=${modelConfigOption.id} value=${effectiveModelId})`
      );
      try {
        const updatedConfigOptions = await this.setSessionConfigOption(
          sessionId,
          modelConfigOption.id,
          effectiveModelId
        );
        if (!updatedConfigOptions) return;
        if (legacyCodex && effectiveModelId === legacyCodex.modelId) {
          const effortOption = this.configOptions.find(
            (opt) => opt.category === 'thought_level' || opt.id === 'reasoning_effort'
          );
          if (effortOption) {
            await this.setSessionConfigOption(sessionId, effortOption.id, legacyCodex.effort);
          }
        }
        this.currentModel = this.resolveModelInfo(effectiveModelId);
        this.logger.debug(
          `[${this.options.sessionId}] ACP session model set via configOption: ${effectiveModelId}`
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

    if (this.transport.kind === 'disconnected') {
      throw new Error('[ACP_MODEL_SWITCH_UNSUPPORTED] ACP connection is not available');
    }
    const connection = this.transport.connection;
    const switched = await this.sessionRuntime.runTransportRetry(
      () =>
        this.sessionRuntime.runSlowWarning(async () => {
          await connection.request<unknown, { sessionId: string; modelId: string }>(
            'session/set_model',
            { sessionId, modelId }
          );
          return true;
        }, 'connection.request(session/set_model)'),
      'setSessionModel'
    );
    if (!switched) return;
    const legacyModelOption = this.findConfigOptionByCategory('model');
    this.commitPartialCategoryAuthority('model', modelId, legacyModelOption?.id);
    this.currentModel = this.resolveModelInfo(modelId);
    if (legacyModelOption) {
      this.retainLegacyConfigOptionValue(legacyModelOption.id, modelId);
    }
    this.logger.debug(
      `[${this.options.sessionId}] ACP session model set via legacy session/set_model: ${modelId}`
    );
  }

  /**
   * Side-effect-free `session/options` query when supported by a V2 agent (P2).
   * Returns `undefined` when the connected agent does not advertise `session.options`.
   */
  async querySessionOptions(cwd: string) {
    if (this.transport.kind === 'disconnected' || !this.transport.ports.queryOptions) {
      return undefined;
    }
    return await this.transport.ports.queryOptions({ cwd });
  }

  /**
   * Archive or unarchive a session through the assembled `archive` port
   * (V2 `session/archive` & `session/unarchive` ahead of `_lody/session/archive`).
   */
  async setSessionArchived(sessionId: ACPSessionId, archived: boolean): Promise<boolean> {
    if (this.transport.kind === 'disconnected' || !this.transport.ports.archive) return false;
    await this.transport.ports.archive.setArchived({
      sessionId: asAgentWireSessionId(sessionId),
      archived,
    });
    return true;
  }

  /**
   * Update session title via V2 `session/set_title` when advertised (`session.title`).
   */
  async setSessionTitle(sessionId: ACPSessionId, title: string): Promise<boolean> {
    if (this.transport.kind === 'disconnected' || !this.transport.ports.setTitle) return false;
    await this.transport.ports.setTitle(asAgentWireSessionId(sessionId), title);
    return true;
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
