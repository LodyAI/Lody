import {
  BUILTIN_AGENTS,
  type AgentBrandId,
  type AgentConfigCliType,
  type MemoryAgent,
  type MemoryAgentIntegration,
  type MemoryAgentNotice,
} from '@lody/shared';

/** The part of an agent config this join needs; the rest never reaches here. */
export type MemoryAgentConfigSummary = {
  agentType: string;
  name: string;
  cliType?: AgentConfigCliType;
  brandId?: AgentBrandId;
  env?: Record<string, string>;
};

/**
 * One agent on one machine, as the memory panel shows it: Lody's name and icon
 * identity for it, plus what the provider knows about it. `everme` absent means
 * the provider has not adapted this agent — the row exists, but there is nothing to click.
 */
export type MemoryAgentRow = {
  agentType: string;
  cliType: AgentConfigCliType;
  brandId?: AgentBrandId;
  env?: Record<string, string>;
  displayName: string;
  everme?: MemoryAgent;
  /**
   * The provider has not answered for this agent yet. Distinct from `everme`
   * being absent, which is a claim — that the provider does not cover it.
   */
  pending?: true;
};

/** A connected Agent Provider on a global memory item, ready to render its brand mark and tooltip. */
export type MemoryConnectedAgent = {
  readonly agentType: string;
  readonly cliType: AgentConfigCliType;
  readonly brandId?: AgentBrandId;
  readonly env?: Record<string, string>;
  readonly displayName: string;
  readonly integration: MemoryAgentIntegration;
  readonly notice?: MemoryAgentNotice;
};

const builtinName = (agentType: string): string | undefined =>
  BUILTIN_AGENTS.find((agent) => agent.agentType === agentType)?.displayName;

export const inferMemoryAgentCliType = (agentType: string): AgentConfigCliType =>
  BUILTIN_AGENTS.some((agent) => agent.agentType === agentType) ? 'builtin' : 'registry';

const matches = (agent: MemoryAgent, agentType: string): boolean =>
  agent.id === agentType || (agent.aliases?.includes(agentType) ?? false);

/**
 * The panel lists the agents this machine is configured to run, not the ones
 * the provider happens to support: it sits in Lody's settings, so the question
 * it answers is "which of my agents can reach my memory", and an agent the
 * user never set up is not part of that question.
 *
 * Rows are ordered connected, then connectable, then unadapted. Connecting one
 * therefore lifts it to the top on the next inventory, which is the only
 * feedback the row itself gives — its button changes, but its place is what
 * the eye catches.
 */
export function buildMemoryAgentRows(
  configs: readonly MemoryAgentConfigSummary[],
  reported: readonly MemoryAgent[],
  /** False until the provider's first reply; rows stay unjudged until then. */
  answered = true
): MemoryAgentRow[] {
  const rows = new Map<string, MemoryAgentRow>();
  for (const config of configs) {
    const everme = reported.find((agent) => matches(agent, config.agentType));
    const key = everme?.id ?? config.agentType;
    if (rows.has(key)) continue;
    rows.set(key, {
      agentType: config.agentType,
      cliType: config.cliType ?? inferMemoryAgentCliType(config.agentType),
      ...(config.brandId ? { brandId: config.brandId } : {}),
      ...(config.env ? { env: config.env } : {}),
      displayName: builtinName(config.agentType) ?? everme?.displayName ?? config.name,
      ...(everme ? { everme } : {}),
      ...(everme || answered ? {} : { pending: true as const }),
    });
  }
  const rank = (row: MemoryAgentRow): number => {
    if (!row.everme) return 2;
    return row.everme.connected ? 0 : 1;
  };
  return [...rows.values()].sort((left, right) => rank(left) - rank(right));
}

/**
 * Connected Agent Providers for a global memory item. Matches Lody's configured
 * agents first so brand icons and names follow this machine's configs, and falls
 * back to provider-reported connected agents when a connection exists outside
 * Lody's config list or before configs arrive.
 */
export function resolveConnectedMemoryAgents(
  configs: readonly MemoryAgentConfigSummary[],
  reported: readonly MemoryAgent[]
): MemoryConnectedAgent[] {
  const matched = buildMemoryAgentRows(configs, reported)
    .filter((row): row is MemoryAgentRow & { everme: MemoryAgent } =>
      Boolean(row.everme?.connected)
    )
    .map((row) => ({
      agentType: row.agentType,
      cliType: row.cliType,
      ...(row.brandId ? { brandId: row.brandId } : {}),
      ...(row.env ? { env: row.env } : {}),
      displayName: row.displayName,
      integration: row.everme.integration,
      ...(row.everme.notice ? { notice: row.everme.notice } : {}),
    }));
  if (matched.length > 0) return matched;
  return reported
    .filter((agent) => agent.connected)
    .map((agent) => ({
      agentType: agent.id,
      cliType: inferMemoryAgentCliType(agent.id),
      displayName: builtinName(agent.id) ?? agent.displayName,
      integration: agent.integration,
      ...(agent.notice ? { notice: agent.notice } : {}),
    }));
}
