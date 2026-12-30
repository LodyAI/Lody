/**
 * Flattened Capability Ports and Negotiated Capabilities contracts.
 *
 * Drivers bind `AgentSessionPorts` once after `initialize` following strict priority:
 *   P1: ACP v2 Stable Baseline
 *   P2: ACP v2 Unstable / Draft (when advertised in `capabilities`)
 *   P3: `acp-extension-core` (`_lody/*` / `ai.lody/*`, when advertised in `_meta`)
 *
 * Upper layers invoke typed ports directly without protocol-version branches.
 */

import type { SessionGoalAction } from '../goal';
import type { SubmissionOutcome } from './events';
import type {
  AgentProtocolVersion,
  AgentWireSessionId,
  DomainAuthMethod,
  DomainAvailableCommand,
  DomainConfigOption,
  DomainContentBlock,
  DomainGoalControl,
  DomainWorktreeProject,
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

/** Protocol-neutral snapshot of capabilities negotiated during `initialize`. */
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
    readonly skillCommands: boolean;
    readonly systemPromptReplace: boolean;
  };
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
    readonly worktreeProject: boolean;
    readonly answerNotes: boolean;
    readonly usageLedger: boolean;
    readonly rawMeta?: Record<string, unknown>;
  };
}

/** Optional legacy model state returned by V1 `newSession`/`loadSession`/`forkSession`. */
export interface LegacySessionModelState {
  readonly currentModelId?: string;
  readonly availableModels?: readonly {
    readonly modelId: string;
    readonly name?: string;
    readonly description?: string | null;
  }[];
}

/** Optional legacy mode state returned by V1 `newSession`/`loadSession`/`forkSession`. */
export interface LegacySessionModeState {
  readonly currentModeId?: string;
  readonly availableModes: readonly {
    readonly id: string;
    readonly name: string;
    readonly description?: string | null;
  }[];
}

/** Initial session state returned by `createSession`, `resumeSession`, or `forkSession`. */
export interface EstablishedAgentSession {
  readonly sessionId: AgentWireSessionId;
  readonly configOptions?: readonly DomainConfigOption[];
  readonly availableCommands?: readonly DomainAvailableCommand[];
  readonly rawMeta?: Record<string, unknown> | null;
  readonly legacyModes?: LegacySessionModeState;
  readonly legacyModelState?: LegacySessionModelState;
}

/** Input parameters for creating a fresh upstream session. */
export interface CreateAgentSessionParams {
  readonly cwd: string;
  readonly mcpServers: readonly DomainMcpServerConfig[];
  readonly initialConfigValues?: Readonly<Record<string, string | boolean>>;
  readonly modelId?: string;
  readonly systemPrompt?: DomainSystemPromptInput;
  readonly worktreeProject?: DomainWorktreeProject;
  readonly additionalDirectories?: readonly string[];
  readonly signal?: AbortSignal;
}

/** Input parameters for resuming or replaying an existing upstream session. */
export interface ResumeAgentSessionParams {
  readonly sessionId: AgentWireSessionId;
  readonly cwd: string;
  readonly mcpServers: readonly DomainMcpServerConfig[];
  readonly mode: 'reattach' | 'replay_from_start';
  readonly initialConfigValues?: Readonly<Record<string, string | boolean>>;
  readonly modelId?: string;
  readonly systemPrompt?: DomainSystemPromptInput;
  readonly worktreeProject?: DomainWorktreeProject;
  readonly additionalDirectories?: readonly string[];
  readonly signal?: AbortSignal;
}

/** Input parameters for forking an existing upstream session. */
export interface ForkAgentSessionParams {
  readonly sourceSessionId: AgentWireSessionId;
  readonly cwd: string;
  readonly mcpServers: readonly DomainMcpServerConfig[];
  readonly cursorId?: string;
  readonly forkAtTurnId?: string;
  readonly initialConfigValues?: Readonly<Record<string, string | boolean>>;
  readonly modelId?: string;
  readonly worktreeProject?: DomainWorktreeProject;
  readonly additionalDirectories?: readonly string[];
  readonly systemPrompt?: DomainSystemPromptInput;
  readonly signal?: AbortSignal;
}

/** Prompt or mid-turn steer payload submitted through `AgentSessionPorts.submitPrompt`. */
export interface AgentPromptSubmission {
  readonly sessionId: AgentWireSessionId;
  readonly idempotencyKey: string;
  readonly content: readonly DomainContentBlock[];
  readonly deliveryIntent: 'prompt' | 'steer';
  readonly goalControl?: DomainGoalControl;
  readonly meta?: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

/** Query filter for `_lody/rate_limits/get`. */
export interface DomainRateLimitsRequest {
  readonly sessionId?: string;
  readonly accountId?: string;
  readonly modelId?: string;
}

/** Typed goal status-action acknowledgement returned by `_lody/session/goal`. */
export interface DomainGoalControlResponse {
  readonly goal?: { readonly status?: string } | null;
}

/**
 * Complete flat polymorphic port bundle bound to a negotiated connection.
 * Absent optional capabilities mean neither V2 nor `acp-extension-core` advertised the feature.
 */
export interface AgentSessionPorts {
  readonly capabilities: NegotiatedAgentCapabilities;
  readonly supportsMidTurnSteer: boolean;

  createSession(params: CreateAgentSessionParams): Promise<EstablishedAgentSession>;
  resumeSession?(params: ResumeAgentSessionParams): Promise<EstablishedAgentSession>;
  closeSession?(sessionId: AgentWireSessionId, signal?: AbortSignal): Promise<void>;
  deleteSession?(sessionId: AgentWireSessionId, signal?: AbortSignal): Promise<void>;
  forkSession?(params: ForkAgentSessionParams): Promise<EstablishedAgentSession>;

  submitPrompt(submission: AgentPromptSubmission): Promise<SubmissionOutcome>;

  /**
   * Mutate a live session config option.
   * Returns a replacement `configOptions` snapshot (including `[]`) when the
   * agent returned one, or `undefined` when omitted (caller falls back to
   * updating the requested option's `currentValue`).
   */
  setConfigOption(
    sessionId: AgentWireSessionId,
    configId: string,
    value: string | boolean,
    signal?: AbortSignal
  ): Promise<readonly DomainConfigOption[] | undefined>;

  cancelSession(sessionId: AgentWireSessionId, signal?: AbortSignal): Promise<void>;
  cancelSubagent?(
    parentSessionId: AgentWireSessionId,
    target: {
      readonly childSessionId?: AgentWireSessionId;
      readonly subagentId: string;
      readonly reason?: string;
    }
  ): Promise<void>;

  queryOptions?(params: {
    readonly cwd: string;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly configOptions: readonly DomainConfigOption[];
    readonly availableCommands?: readonly DomainAvailableCommand[];
    readonly rawMeta?: Record<string, unknown> | null;
  }>;

  readonly archive?: {
    readonly strategy: 'v2-native' | 'lody-extension-native' | 'lody-extension-title-marker';
    setArchived(params: {
      readonly sessionId: AgentWireSessionId;
      readonly archived: boolean;
    }): Promise<void>;
  };

  setTitle?(sessionId: AgentWireSessionId, title: string): Promise<void>;

  readonly goal?: {
    readonly supportedActions: readonly SessionGoalAction[];
    sendStatusAction(
      sessionId: AgentWireSessionId,
      action: Extract<SessionGoalAction, 'pause' | 'clear'>
    ): Promise<DomainGoalControlResponse>;
  };

  queryRateLimits?(request?: DomainRateLimitsRequest): Promise<unknown>;
}
