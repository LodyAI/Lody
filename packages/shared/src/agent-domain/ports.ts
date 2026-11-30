/**
 * Capability Ports and Negotiated Capabilities contracts.
 *
 * Assembled once after `initialize` by `assembleSessionPorts` using the 3-tier
 * routing priority:
 *   P1: ACP v2 Stable Baseline
 *   P2: ACP v2 Unstable / Draft (when advertised in `capabilities`)
 *   P3: `acp-extension-core` (`_lody/*` / `ai.lody/*`, when advertised in `_meta`)
 *
 * Upper business layers (`SessionExecutionService`, `acp-capabilities`, etc.)
 * invoke typed ports directly without checking protocol versions or raw capability
 * flags at call sites.
 */

import type { SessionGoalAction } from '../goal';
import type { SubmissionOutcome } from './events';
import type {
  AgentProtocolVersion,
  AgentWireSessionId,
  DomainAuthMethod,
  DomainAuthStatusSnapshot,
  DomainAvailableCommand,
  DomainConfigOption,
  DomainContentBlock,
} from './types';

/** Normalized MCP transport server spec passed at session setup/resume/fork. */
export type DomainMcpServerConfig =
  | {
      readonly type: 'stdio';
      readonly name: string;
      readonly command: string;
      readonly args: readonly string[];
      readonly env: readonly { readonly name: string; readonly value: string }[];
    }
  | {
      readonly type: 'http' | 'sse';
      readonly name: string;
      readonly url: string;
      readonly headers: readonly { readonly name: string; readonly value: string }[];
    }
  | {
      readonly type: 'acp';
      readonly name: string;
      readonly serverId: string;
    };

/** Structured system prompt control supported natively in ACP v2 (`systemPrompt`). */
export type DomainSystemPromptInput =
  | { readonly mode: 'append'; readonly content: string }
  | { readonly mode: 'replace'; readonly content: string };

/**
 * Protocol-neutral snapshot of capabilities negotiated during `initialize`.
 * Used exclusively by `assembleSessionPorts` and capability caching.
 */
export interface NegotiatedAgentCapabilities {
  readonly protocolVersion: AgentProtocolVersion;
  readonly agentInfo?: {
    readonly name: string;
    readonly title?: string | null;
    readonly version: string;
  };
  readonly authMethods: readonly DomainAuthMethod[];
  readonly promptContent: {
    readonly image: boolean;
    readonly audio: boolean;
    readonly embeddedContext: boolean;
    readonly skillBlock: boolean;
    readonly inlineSkillBlock: boolean;
  };
  readonly mcpTransports: {
    readonly stdio: boolean;
    readonly http: boolean;
    readonly sse: boolean;
    readonly acpChannel: boolean;
  };
  readonly session: {
    readonly resume: boolean;
    readonly loadLegacy: boolean;
    readonly list: boolean;
    readonly fork: boolean;
    readonly close: boolean;
    readonly delete: boolean;
    readonly optionsProbe: boolean;
    readonly archive: boolean;
    readonly setTitle: boolean;
    readonly statusQuery: boolean;
    readonly skillCommands: boolean;
    readonly systemPromptReplace: boolean;
  };
  readonly authStatus: boolean;
  readonly llmProviders: boolean;
  readonly lodyExtensions: {
    readonly sessionConfigSeed: boolean;
    readonly sessionTitleAuto: boolean;
    readonly sessionArchiveMode?: 'native' | 'title-marker';
    readonly forkAtTurn: boolean;
    readonly acknowledgedSteerLegacy: boolean;
    readonly sessionActivityLegacy: boolean;
    readonly subagentsLegacy: {
      readonly events: boolean;
      readonly cancel: boolean;
    };
    readonly goalActions: readonly SessionGoalAction[];
    readonly rateLimits?: {
      readonly version: 1;
      readonly query?: true;
    };
    readonly mcpApps: boolean;
    readonly worktreeProject: boolean;
    readonly answerNotes: boolean;
    readonly usageLedger: boolean;
    readonly rawMeta?: Record<string, unknown>;
  };
}

/** Initial session state returned by `new`, `resume`, or `fork`. */
export interface EstablishedAgentSession {
  readonly sessionId: AgentWireSessionId;
  readonly configOptions: readonly DomainConfigOption[];
  readonly availableCommands?: readonly DomainAvailableCommand[];
  readonly worktreeProjectDir?: string;
}

/** Input parameters for creating a fresh upstream session. */
export interface CreateAgentSessionParams {
  readonly cwd: string;
  readonly mcpServers: readonly DomainMcpServerConfig[];
  readonly initialConfigValues?: Readonly<Record<string, string | boolean>>;
  readonly systemPrompt?: DomainSystemPromptInput;
  readonly worktreeProject?: Record<string, unknown>;
  readonly additionalDirectories?: readonly string[];
}

/** Input parameters for resuming or replaying an existing upstream session. */
export interface ResumeAgentSessionParams {
  readonly sessionId: AgentWireSessionId;
  readonly cwd: string;
  readonly mcpServers: readonly DomainMcpServerConfig[];
  readonly mode: 'reattach' | 'replay_from_start';
  readonly initialConfigValues?: Readonly<Record<string, string | boolean>>;
  readonly systemPrompt?: DomainSystemPromptInput;
  readonly additionalDirectories?: readonly string[];
}

/** Prompt or mid-turn steer payload submitted through `PromptSubmissionPort`. */
export interface AgentPromptSubmission {
  readonly sessionId: AgentWireSessionId;
  readonly idempotencyKey: string;
  readonly content: readonly DomainContentBlock[];
  readonly deliveryIntent: 'prompt' | 'steer';
  readonly expectedTurnId?: string;
  readonly goalControl?: Record<string, unknown>;
  readonly meta?: Record<string, unknown>;
}

/** Side-effect-free `session/options` probe port (P2). */
export interface ConfigOptionsDiscoveryPort {
  queryOptions(params: {
    readonly cwd: string;
    readonly configValues?: Readonly<Record<string, string | boolean>>;
  }): Promise<{
    readonly configOptions: readonly DomainConfigOption[];
    readonly availableCommands?: readonly DomainAvailableCommand[];
  }>;
}

/** `auth/status` query & live subscription port (P2). */
export interface AuthStatusPort {
  getStatus(): Promise<DomainAuthStatusSnapshot>;
}

/** `providers/list`, `providers/set`, and `providers/disable` port (P2). */
export interface LlmProviderRoutingPort {
  listProviders(): Promise<readonly Record<string, unknown>[]>;
  setProvider(providerId: string, config: Record<string, unknown>): Promise<void>;
  disableProvider(providerId: string): Promise<void>;
}

/** Core session lifecycle port (`new`, `resume`, `close`, `delete`, `list`). */
export interface SessionLifecyclePort {
  createSession(params: CreateAgentSessionParams): Promise<EstablishedAgentSession>;
  resumeSession?(params: ResumeAgentSessionParams): Promise<EstablishedAgentSession>;
  closeSession?(sessionId: AgentWireSessionId): Promise<void>;
  deleteSession?(sessionId: AgentWireSessionId): Promise<void>;
  listSessions?(params?: {
    readonly cwd?: string;
    readonly cursor?: string;
    readonly archived?: boolean;
  }): Promise<{
    readonly sessions: readonly {
      readonly sessionId: AgentWireSessionId;
      readonly cwd: string;
      readonly title?: string | null;
      readonly updatedAt?: string | null;
      readonly archived?: boolean;
      readonly meta?: Record<string, unknown> | null;
    }[];
    readonly nextCursor?: string | null;
  }>;
}

/** Unified prompt & mid-turn steering submission port (P1 V2 `session/prompt` vs P3 V1 `_lody/session/steer`). */
export interface PromptSubmissionPort {
  readonly supportsMidTurnSteer: boolean;
  submit(submission: AgentPromptSubmission): Promise<SubmissionOutcome>;
}

/** Configuration mutation port (`session/set_config_option`, encapsulating V1 `set_mode` inside V1 driver). */
export interface SessionConfigPort {
  setConfigOption(
    sessionId: AgentWireSessionId,
    configId: string,
    value: string | boolean
  ): Promise<readonly DomainConfigOption[]>;
}

/** Fine-grained cancellation port covering foreground turns, child sessions, tool calls, and terminals. */
export interface CancellationPort {
  cancelSession(sessionId: AgentWireSessionId): Promise<void>;
  cancelToolCall?(sessionId: AgentWireSessionId, toolCallId: string): Promise<void>;
  cancelTerminal?(sessionId: AgentWireSessionId, terminalId: string): Promise<void>;
  cancelSubagent?(
    parentSessionId: AgentWireSessionId,
    target: { readonly childSessionId?: AgentWireSessionId; readonly subagentId: string }
  ): Promise<void>;
}

/** Session fork port (P2 V2 `cursorId` fork vs P3 `forkAtTurn` extension). */
export interface SessionForkPort {
  forkSession(params: {
    readonly sourceSessionId: AgentWireSessionId;
    readonly cwd: string;
    readonly mcpServers: readonly DomainMcpServerConfig[];
    readonly cursorId?: string;
    readonly turnIndex?: number;
    readonly initialConfigValues?: Readonly<Record<string, string | boolean>>;
  }): Promise<EstablishedAgentSession>;
}

/** Session archive/unarchive port (P2 V2 `session/archive` vs P3 `_lody/session/archive`). */
export interface SessionArchivePort {
  readonly strategy: 'v2-native' | 'lody-extension-native' | 'lody-extension-title-marker';
  setArchived(params: {
    readonly sessionId: AgentWireSessionId;
    readonly cwd: string;
    readonly archived: boolean;
    readonly currentTitle?: string | null;
  }): Promise<void>;
}

/** Explicit user session rename port (`session/set_title`, P2). */
export interface SessionTitleSyncPort {
  setTitle(sessionId: AgentWireSessionId, title: string): Promise<void>;
}

/** On-demand `session/status` inspection port (P2). */
export interface SessionStatusQueryPort {
  getStatus(sessionId: AgentWireSessionId): Promise<Record<string, unknown>>;
}

/** Lody Goal status-action port (`pause` / `clear` over `_lody/session/goal`, P3). */
export interface GoalControlPort {
  readonly supportedActions: readonly SessionGoalAction[];
  sendStatusAction(
    sessionId: AgentWireSessionId,
    action: Extract<SessionGoalAction, 'pause' | 'clear'>
  ): Promise<Record<string, unknown>>;
}

/** Lody subscription quota / rate-limit query port (`_lody/rate_limits/get`, P3). */
export interface RateLimitsPort {
  readonly canQuery: boolean;
  queryRateLimits?(): Promise<unknown>;
}

/** Lody MCP Apps proxy port (`_lody/mcp_apps/*`, P3). */
export interface McpAppsProxyPort {
  callResource(method: string, params: Record<string, unknown>): Promise<unknown>;
}

/**
 * Complete polymorphic port bundle bound to a negotiated connection.
 * Absent optional ports mean neither V2 nor `acp-extension-core` advertised the feature.
 */
export interface AgentSessionPorts {
  readonly capabilities: NegotiatedAgentCapabilities;
  readonly lifecycle: SessionLifecyclePort;
  readonly prompt: PromptSubmissionPort;
  readonly config: SessionConfigPort;
  readonly cancel: CancellationPort;
  readonly discovery?: ConfigOptionsDiscoveryPort;
  readonly authStatus?: AuthStatusPort;
  readonly providers?: LlmProviderRoutingPort;
  readonly fork?: SessionForkPort;
  readonly archive?: SessionArchivePort;
  readonly titleSync?: SessionTitleSyncPort;
  readonly statusQuery?: SessionStatusQueryPort;
  readonly goal?: GoalControlPort;
  readonly rateLimits?: RateLimitsPort;
  readonly mcpApps?: McpAppsProxyPort;
}
