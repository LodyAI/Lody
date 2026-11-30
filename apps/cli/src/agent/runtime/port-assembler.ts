/**
 * Pure polymorphic `CapabilityPortAssembler` (`runtime/port-assembler.ts`).
 *
 * Resolves the 3-tier capability routing priority once after `initialize`:
 *   P1: ACP v2 Stable Baseline
 *   P2: ACP v2 Unstable / Draft (when advertised in `capabilities`)
 *   P3: `acp-extension-core` (`_lody/*` / `ai.lody/*`, when advertised in `_meta`)
 *
 * Zero `@agentclientprotocol/sdk` or `acp-extension-core` imports live here.
 */

import type {
  AgentSessionPorts,
  AuthStatusPort,
  CancellationPort,
  ConfigOptionsDiscoveryPort,
  GoalControlPort,
  LlmProviderRoutingPort,
  McpAppsProxyPort,
  NegotiatedAgentCapabilities,
  PromptSubmissionPort,
  RateLimitsPort,
  SessionArchivePort,
  SessionConfigPort,
  SessionForkPort,
  SessionLifecyclePort,
  SessionStatusQueryPort,
  SessionTitleSyncPort,
} from '@lody/shared/agent-domain';

/** Candidate port implementations supplied by the active V2 or V1 driver and Lody extensions. */
export interface CandidateDriverPorts {
  readonly capabilities: NegotiatedAgentCapabilities;
  readonly lifecycle: SessionLifecyclePort;
  readonly prompt: PromptSubmissionPort;
  readonly config: SessionConfigPort;
  readonly cancel: CancellationPort;
  readonly v2Native?: {
    readonly discovery?: ConfigOptionsDiscoveryPort;
    readonly authStatus?: AuthStatusPort;
    readonly providers?: LlmProviderRoutingPort;
    readonly fork?: SessionForkPort;
    readonly archive?: SessionArchivePort;
    readonly titleSync?: SessionTitleSyncPort;
    readonly statusQuery?: SessionStatusQueryPort;
  };
  readonly lodyExtensions?: {
    readonly fork?: SessionForkPort;
    readonly archive?: SessionArchivePort;
    readonly goal?: GoalControlPort;
    readonly rateLimits?: RateLimitsPort;
    readonly mcpApps?: McpAppsProxyPort;
  };
}

/**
 * Assemble the immutable `AgentSessionPorts` bundle for a negotiated connection.
 * Overlapping capabilities always select `v2Native` (P1/P2) ahead of `lodyExtensions` (P3),
 * while Lody-only capabilities (`goal`, `rateLimits`, `mcpApps`) compose alongside V2 or V1.
 */
export const assembleSessionPorts = (candidates: CandidateDriverPorts): AgentSessionPorts => {
  const { capabilities, v2Native, lodyExtensions } = candidates;

  const discovery = capabilities.session.optionsProbe ? v2Native?.discovery : undefined;
  const authStatus = capabilities.authStatus ? v2Native?.authStatus : undefined;
  const providers = capabilities.llmProviders ? v2Native?.providers : undefined;

  const fork =
    (capabilities.protocolVersion === 2 && capabilities.session.fork
      ? v2Native?.fork
      : undefined) ??
    (capabilities.session.fork ? (lodyExtensions?.fork ?? v2Native?.fork) : undefined);

  const archive =
    (capabilities.session.archive ? v2Native?.archive : undefined) ??
    (capabilities.lodyExtensions.sessionArchiveMode ? lodyExtensions?.archive : undefined);

  const titleSync = capabilities.session.setTitle ? v2Native?.titleSync : undefined;
  const statusQuery = capabilities.session.statusQuery ? v2Native?.statusQuery : undefined;

  const goal =
    capabilities.lodyExtensions.goalActions.length > 0 ? lodyExtensions?.goal : undefined;
  const rateLimits = capabilities.lodyExtensions.rateLimits
    ? lodyExtensions?.rateLimits
    : undefined;
  const mcpApps = capabilities.lodyExtensions.mcpApps ? lodyExtensions?.mcpApps : undefined;

  return Object.freeze({
    capabilities,
    lifecycle: candidates.lifecycle,
    prompt: candidates.prompt,
    config: candidates.config,
    cancel: candidates.cancel,
    ...(discovery ? { discovery } : {}),
    ...(authStatus ? { authStatus } : {}),
    ...(providers ? { providers } : {}),
    ...(fork ? { fork } : {}),
    ...(archive ? { archive } : {}),
    ...(titleSync ? { titleSync } : {}),
    ...(statusQuery ? { statusQuery } : {}),
    ...(goal ? { goal } : {}),
    ...(rateLimits ? { rateLimits } : {}),
    ...(mcpApps ? { mcpApps } : {}),
  });
};
